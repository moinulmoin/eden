import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import process from "node:process";
import { absentResult, cachedDockerfile, canaryHelper, childFailure, cleanImage, dryLoadImportFault, installedContext, sha256 } from "./transaction-fixture.mjs";
import { control } from "./transaction-control.mjs";
import { assertWriterTransition, observeWriters } from "./transaction-observation.mjs";

const [configPath, ...originalArgs] = process.argv.slice(2);
const state = control(configPath);
const { config } = state;
const COMMANDS = ["build", "buildx", "container", "context", "cp", "create", "exec", "image", "info", "inspect", "kill", "network", "pause", "pull", "restart", "rm", "run",
  "save", "start", "stop", "system", "unpause", "update", "version", "volume", "wait"];
const VERBS = ["build", "connect", "create", "disconnect", "exec", "export", "history", "import", "inspect", "imagetools", "ls", "load", "pause", "prune", "pull", "push",
  "rename", "restart", "rm", "run", "save", "start", "stats", "stop", "tag", "top", "unpause", "update", "wait"];
const args = [...originalArgs];
const offset = args[0] === "--host" ? 2 : 0;
const command = args[offset], verb = args[offset + 1];
assert.ok(command && !command.startsWith("-"), "Use the explicit pinned host selector before the engine command.");
let dispatched = false;
process.on("uncaughtException", (error) => {
  const failed = () => process.stderr.write("The validation proxy failed; the command was not completed.\n");
  try {
    state.record({ event: "proxy-failure", command: COMMANDS.includes(command) ? command : "other", verb: VERBS.includes(verb) ? verb : null, dispatched,
      name: typeof error?.name === "string" && /^[A-Za-z]{1,40}$/u.test(error.name) ? error.name : "other",
      site: /transaction-proxy\.mjs:\d+:\d+/u.exec(error.stack ?? "")?.[0] ?? null,
      message: error?.code === "ERR_ASSERTION" && error.generatedMessage === false && typeof error.message === "string" &&
        /^[A-Za-z0-9 .,;:'()/=-]{1,160}$/u.test(error.message) ? error.message : null });
    failed();
  } catch { failed(); }
  process.exit(70);
});
const build = command === "build" || command === "buildx" && verb === "build";
const subject = args.at(-1);
const argument = (flag) => args[args.indexOf(flag) + 1];
const labels = Object.fromEntries(args.flatMap((value, index) => args[index - 1] === "--label" ? [value.split(/=(.*)/su).slice(0, 2)] : []));
const real = (values, options = {}) => spawnSync(config.executable, values, {
  encoding: "utf8", stdio: ["inherit", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024,
  timeout: 1_200_000, ...options,
});
const inspect = (kind, ref) => {
  const result = real(["--host", config.socket, kind, "inspect", "--format", "{{json .}}", ref], { timeout: 10_000 });
  if (result.status === 0 && !result.signal) return { item: JSON.parse(result.stdout) };
  if (absentResult(result, kind, ref)) return { absent: true };
  const stdout = (result.stdout ?? "").trim(), stderr = (result.stderr ?? "").trim();
  state.record({ event: "inspect-inconclusive", kind, command: COMMANDS.includes(command) ? command : "other", verb: VERBS.includes(verb) ? verb : null,
    ref: /^sha256:[a-f0-9]{64}$/u.test(ref) ? "image-id" : /^[a-f0-9]{64}$/u.test(ref) ? "id" : /^eden-/u.test(ref) ? "name" : "other",
    exit: Number.isInteger(result.status) ? result.status : null, stdout: stdout === "" ? "empty" : stdout === "[]" ? "array" : "other",
    stderr: /^Error(?: response from daemon)?: No such /u.test(stderr) ? "absent-shape" : /^Error response from daemon/u.test(stderr) ? "daemon" :
      /^Error: /u.test(stderr) ? "cli" : stderr === "" ? "empty" : "other" });
  return { inconclusive: true };
};
const classified = (kind, ref) => {
  const result = ref ? inspect(kind, ref) : { absent: true };
  if (result.inconclusive) {
    process.stderr.write("The pinned engine inspection was inconclusive; the command was not dispatched.\n");
    process.exit(93);
  }
  return result;
};
const secrets = [
  ...Object.entries(process.env).filter(([name]) => /(?:TOKEN|PASSWORD|API_KEY|POSTGRES_URL)$/u.test(name)).map(([, value]) => value),
  ...config.envFiles.filter((path) => existsSync(path)).flatMap((path) => readFileSync(path, "utf8").split("\n")
    .filter((line) => line.includes("=")).flatMap((line) => {
      const value = line.slice(line.indexOf("=") + 1);
      return [value, /postgres:\/\/[^:]+:([^@]+)@/u.exec(value)?.[1]];
    })),
].filter((value) => value && value.length >= 12);
if (config.secretSocket) await new Promise((resolvePromise, reject) => {
  const peer = createConnection(config.secretSocket);
  let reply = "";
  peer.once("connect", () => peer.end(JSON.stringify({ values: secrets, all: build }) + "\n"));
  peer.on("data", (chunk) => { reply += chunk; if (reply.length > 4 * 1024 * 1024) peer.destroy(); });
  peer.once("error", reject); peer.setTimeout(5000, () => { peer.destroy(); reject(new Error("The private secret scanner did not acknowledge input.")); });
  peer.once("close", () => {
    try {
      assert.ok(reply.length <= 4 * 1024 * 1024);
      if (build) {
        const known = JSON.parse(reply);
        assert.ok(Array.isArray(known) && known.length <= 32768 && known.every((value) => typeof value === "string" && value.length <= 8192));
        for (const value of known) if (!secrets.includes(value)) secrets.push(value);
      } else assert.equal(reply, "ok\n");
      resolvePromise();
    } catch { reject(new Error("The private secret scanner did not acknowledge input.")); }
  });
});
if (secrets.some((value) => args.some((arg) => arg.includes(value)))) {
  state.record({ event: "secret-in-argv" });
  process.exit(91);
}

let role = labels["dev.eden.role"] ?? (labels["eden.eve.packaging-container-nonce"] ? "packaging" : undefined);
let inspectedContainer;
const containerAction = command === "container" ? verb : command;
if (!role && ["start", "restart", "stop", "kill", "rm", "update", "pause", "unpause", "exec", "cp", "wait"].includes(containerAction)) {
  const start = offset + (command === "container" ? 2 : 1);
  const ref = containerAction === "exec" ? args.slice(start).find((value) => /^[a-f0-9]{64}$/u.test(value)) :
    containerAction === "cp" ? args.slice(start).find((value) => /^(?:[a-f0-9]{64}|eden-[^:]+):/u.test(value))?.split(":")[0] : subject;
  const item = classified("container", ref).item;
  inspectedContainer = item;
  role = item?.Config?.Labels?.["dev.eden.role"];
}
if (!role && ["network", "volume", "image", "container"].includes(command) && verb === "rm") {
  const item = classified(command, subject).item;
  role = (item?.Config?.Labels ?? item?.Labels)?.["dev.eden.role"];
}
if (!role && ["network", "volume", "image", "container"].includes(command) && verb === "inspect") {
  const ref = args.findLast((value) => /^(?:sha256:)?[a-f0-9]{64}$/u.test(value) || /^eden-/u.test(value));
  const item = ref ? classified(command, ref).item : undefined;
  if (command === "container") inspectedContainer = item;
  role = (item?.Config?.Labels ?? item?.Labels)?.["dev.eden.role"];
}
role ??= "other";
const helper = /^sandbox-(inventory|disk|empty|gateway)$/u.exec((inspectedContainer?.Config?.Labels ?? labels)["dev.eden.probe-job"] ?? "")?.[1];
let input;
if (build) {
  const fileIndex = args.findIndex((value) => value === "--file" || value === "-f");
  const path = args[fileIndex + 1];
  const source = args.at(-1) !== "-" && path && existsSync(path) ? readFileSync(path, "utf8") : "";
  if (source.includes("npm ci --ignore-scripts") && source.includes("FROM builder AS runtime-deps")) {
    const fixture = JSON.parse(readFileSync(config.fixture, "utf8"));
    const patched = cachedDockerfile(source, fixture);
    const staged = join(config.dockerfiles, sha256(source) + ".Dockerfile");
    writeFileSync(staged, patched, { mode: 0o600 });
    args[fileIndex + 1] = staged;
    args.splice(offset + (command === "buildx" ? 2 : 1), 0, "--build-context", `eden-validation-npm=${fixture.cache}`, "--network", "none");
    state.record({ event: "cache-staged", originalDockerfileSha256: sha256(source), fixtureDockerfileSha256: sha256(patched),
      registryPin: true, integrityPreserved: true, fullAndProductionInstallsUnchanged: true, offline: true, network: "none" });
  }
  const context = args.at(-1);
  const installed = JSON.parse(readFileSync(config.fixture, "utf8")).dist;
  if (context === "-") {
    input = readFileSync(0);
    assert.ok(input.length <= 5 * 1024 * 1024, "The helper source tar exceeded its bound.");
    const expected = await installedContext(installed, path);
    assert.equal(input.length, expected.tar.length, "The helper build did not use the exact installed source tar.");
    assert.ok(input.equals(expected.tar), "The helper source tar differs from its exact installed assets.");
    state.record({ event: "installed-context", context: expected.context, dockerfile: expected.dockerfile,
      sourceContextDigest: expected.digest, installedAssetsVerified: true, files: expected.files });
  }
}

let operation = command, canaryInput;
if (["network", "volume", "image", "container", "buildx"].includes(command)) operation += ":" + verb;
if (command === "container" && verb === "inspect" && helper) operation += ":offline-" + helper;
if (command === "start" && helper && helper !== "gateway") operation += ":offline-" + helper;
if (command === "exec") {
  const admin = args.findIndex((value) => value.endsWith("/admin.mjs"));
  if (admin >= 0) operation += ":admin-" + args[admin + 1];
  else if (args.includes(canaryHelper)) {
    input = readFileSync(0);
    assert.ok(input.length <= 16 * 1024, "The actual canary stdin exceeded its bound.");
    canaryInput = JSON.parse(input);
    assert.ok(["dry-load", "probe"].includes(canaryInput.stage));
    operation += canaryInput.stage === "dry-load" ? ":dry-load" : ":canary";
  }
  else if (args.some((value) => value.endsWith("/offline.mjs"))) operation += ":offline";
}
const readonlyExec = command === "exec" && /:admin-(?:status|disk|version)$/u.test(operation);
const mutating = build || ["create", "run", "start", "restart", "stop", "kill", "rm", "update", "pause", "unpause", "exec"].includes(command) && !readonlyExec ||
  ["network", "volume", "image", "container"].includes(command) && ["create", "run", "start", "restart", "stop", "kill", "update", "pause", "unpause", "exec", "connect", "disconnect", "rm", "tag"].includes(verb);
if (mutating) {
  const pinned = args[0] === "--host" && args[1] === config.socket;
  const legacy = state.plan().validationMode === "legacy" && args[0] !== "--host" &&
    process.env.DOCKER_HOST === config.socket && !process.env.DOCKER_CONTEXT;
  assert.ok(pinned || legacy, "Every real mutation must use the explicit pinned Unix engine; only an explicit legacy plan may use its exact env-selected engine.");
}
const writerAction = ["service", "broker"].includes(role) &&
  ["create", "run", "start", "restart", "stop", "kill", "rm", "update", "pause", "unpause"].includes(containerAction) ? containerAction : undefined;
const key = `engine:${operation}:${role}`;
const reference = /^(?:sha256:)?[a-f0-9]{64}$/u.test(subject) || /^eden-/u.test(subject) ? subject : undefined;
const point = mutating || command === "info" || command === "exec" || command === "wait" || ["network", "volume", "image", "container"].includes(command) && verb === "inspect" ? state.before(key, { role, mutating, stepClass: ["engine-mutation", "record-write", "incidental", "read"].includes(process.env.EDEN_TRANSACTION_STEP_CLASS) ? process.env.EDEN_TRANSACTION_STEP_CLASS : "unclassified",
  ...(helper ? { helper } : {}),
  ...(writerAction ? { writerAction } : {}),
  ...(kindName() ? { name: kindName() } : {}),
  ...(reference ? { ref: reference } : {}) }) : undefined;
const observe = (when) => observeWriters((values) => {
  const result = real(["--host", config.socket, ...values], { timeout: 10_000 });
  assert.ok(result.status === 0 && !result.signal, "The pinned writer inventory could not be read completely.");
  return result.stdout;
}, state.plan().name, state.record, { ...point, when });
const writersBefore = writerAction ? await observe("before") : undefined;
function kindName() {
  if (["create", "run"].includes(command)) return argument("--name");
  return ["network", "volume"].includes(command) && verb === "create" ? subject : undefined;
}
function inject(when) {
  const fault = point && state.claim(point, when);
  if (!fault) return undefined;
  if (["crash", "deny", "lost-reply"].includes(fault.action)) {
    if (when === "before") state.record({ event: "not-dispatched", ...point, when, action: fault.action });
    if (fault.action !== "crash") process.exit(92);
    process.kill(process.ppid, "SIGKILL");
    process.exit(137);
  }
  if (fault.action === "dry-load-import") {
    assert.equal(operation, "exec:dry-load"); assert.equal(role, "probe");
    assert.equal(inspectedContainer.Config.Labels["dev.eden.probe-job"], "runtime-boot");
    assert.equal(canaryInput.build?.metadata?.nodeId, "__root__");
    assert.match(canaryInput.build.metadata.bindingSha256 ?? "", /^[a-f0-9]{64}$/u);
    const receipt = state.events().find((event) => event.call === state.plan().call && event.event === "resource" && event.kind === "container" && event.id === inspectedContainer.Id);
    assert.ok(receipt?.name && receipt.role === "probe" && receipt.labels["dev.eden.probe-job"] === "runtime-boot");
    assert.ok(state.events().some((event) => event.call === state.plan().call && event.event === "image-built" && event.id === inspectedContainer.Image));
    const helperIndex = args.indexOf(canaryHelper);
    assert.equal(helperIndex, args.length - 1); assert.equal(args[helperIndex - 1], "node");
    args.splice(helperIndex, 0, "--import", dryLoadImportFault());
    state.record({ event: "dry-load-import-fault", boundRootOnly: true, immutableImageObserved: true });
    return undefined;
  }
  if (fault.action === "broker-down") {
    assert.equal(operation, "exec:canary"); assert.equal(role, "service");
    const receipt = state.events().findLast((event) => event.call === state.plan().call && event.event === "resource" && event.role === "broker");
    assert.ok(receipt && /^[a-f0-9]{64}$/u.test(receipt.id));
    const broker = classified("container", receipt.id).item;
    assert.equal(broker.Config.Labels["dev.eden.role"], "broker");
    assert.equal(broker.Config.Labels["dev.eden.name"], state.plan().name);
    assert.equal(real(["--host", config.socket, "update", "--restart=no", receipt.id]).status, 0);
    assert.equal(real(["--host", config.socket, "kill", "--signal", "KILL", receipt.id]).status, 0);
    assert.equal(classified("container", receipt.id).item.State.Running, false);
    const health = "fetch('http://127.0.0.1:8080/eve/v1/health').then(async r=>{if(r.status!==200||(await r.json()).ok!==true)process.exit(1)}).catch(()=>process.exit(1))";
    assert.equal(real(["--host", config.socket, "exec", inspectedContainer.Id, "node", "-e", health]).status, 0);
    state.record({ event: "broker-down-health-green", ok: true });
    return undefined;
  }
  return fault.action;
}
inject("before");
dispatched = true;
const result = real(args, input ? { input, stdio: ["pipe", "pipe", "pipe"] } : {});
let output = result.stdout ?? "";
let status = result.status ?? 1;
let stderr = result.stderr ?? "";
if (result.status !== 0 && mutating) state.record({ event: "child-failure",
  ...childFailure(config.executable, args, { exit: result.status, signal: result.signal, stderr }) });
const kind = command === "create" || command === "run" ? "container" : ["volume", "network"].includes(command) && verb === "create" ? command : undefined;
if (result.status === 0 && kind) {
  const ref = output.trim();
  const item = inspect(kind, ref).item;
  if (item) state.record({ event: "resource", kind, id: item.Id ?? item.Name, name: (item.Name ?? ref).replace(/^\//u, ""), role,
    labels: Object.fromEntries(Object.entries(item.Config?.Labels ?? item.Labels ?? {}).filter(([name]) =>
      name.startsWith("dev.eden.") || name.startsWith("eden.eve.") || name === "io.eden.validation.transaction")) });
}
if (result.status === 0 && build) {
  assert.ok(args.includes("--iidfile") || args.includes("--quiet"), "Every observed image build must return an exact image identity.");
  const id = args.includes("--iidfile") ? readFileSync(argument("--iidfile"), "utf8").trim() : output.trim();
  assert.match(id, /^sha256:[a-f0-9]{64}$/u);
  state.record({ event: "image-built", id });
  await cleanImage(config.executable, config.socket, id, secrets, { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_CONFIG: process.env.DOCKER_CONFIG });
  state.record({ event: "image-scanned", id, ok: true });
}
if (["exec:canary", "exec:dry-load"].includes(operation) && output.length <= 8192) {
  try {
    const verdict = JSON.parse(output);
    if (typeof verdict.ok === "boolean" && ["EVE_DOCKER_SANDBOX_CANARY_READY", "EVE_DOCKER_SANDBOX_PROBE", "EVE_DOCKER_SANDBOX_ISOLATION", "CLEANUP_UNVERIFIED"].includes(verdict.code) &&
      ["input", "materialize", "load", "open", "files", "ownership", "raw-network", "egress", "cleanup", "complete"].includes(verdict.stage)) {
      state.record({ event: "canary-verdict", inputStage: canaryInput.stage, ok: verdict.ok, code: verdict.code, stage: verdict.stage });
    }
  } catch { state.record({ event: "canary-verdict-invalid" }); }
}
if (command === "start" && helper && helper !== "gateway" && output.length <= 8192) {
  try {
    const verdict = JSON.parse(output.trim().split("\n").at(-1));
    const code = typeof verdict?.error?.code === "string" ? verdict.error.code : null;
    if (code !== null && /^EVE_DOCKER_SANDBOX_[A-Z_]{1,40}$/u.test(code)) state.record({ event: "helper-verdict", helper, ok: false, code });
    else state.record({ event: "helper-verdict", helper, ok: verdict?.version === 1 && result.status === 0 });
  } catch { state.record({ event: "helper-verdict-invalid", helper }); }
}
const writerRef = writerAction === "run" && result.status === 0 ? output.trim() : reference;
if (point) state.after(point, { exit: result.status ?? 1, ...(reference ? { ref: reference } : {}),
  ...(writerAction ? { writerRef } : {}),
  ...(command === "wait" && /^\d+$/u.test(output.trim()) ? { observedExitCode: Number(output.trim()) } : {}) });
if (writerAction) assertWriterTransition(writersBefore, await observe("after"), writerAction, role, writerRef, result.status);
const fault = inject("after");
if (["ledger-corrupt", "ledger-incomplete"].includes(fault)) {
  assert.equal(helper, "inventory"); assert.equal(command, "start"); assert.equal(status, 0);
  const lines = output.trim().split("\n");
  assert.equal(JSON.parse(lines.at(-1)).type, "complete");
  if (fault === "ledger-incomplete") lines.pop();
  else { const index = lines.findIndex((line) => JSON.parse(line).type === "session"); assert.ok(index >= 0); lines[index] = "{"; }
  output = lines.join("\n") + "\n";
}
if (fault === "disk-low") {
  assert.equal(helper, "disk"); assert.equal(command, "start"); assert.equal(status, 0);
  output = JSON.stringify({ error: { code: "EVE_DOCKER_SANDBOX_DISK", message: "The validation disk observation is below the reserve.", remediation: "Free storage on the Docker engine before retrying." } }) + "\n";
  status = 1;
}
if (fault === "ledger-missing") {
  assert.equal(command, "volume"); assert.equal(verb, "inspect"); assert.equal(role, "ledger");
  output = ""; stderr = "Error response from daemon: No such volume: " + subject + "\n"; status = 1;
}
if (fault === "helper-mount-escape") {
  assert.ok(helper === "disk" || helper === "inventory"); assert.equal(command, "container"); assert.equal(verb, "inspect");
  let changed = false;
  const change = (value) => {
    if (!value || typeof value !== "object") return;
    if (value.Type === "volume" && (value.Destination === "/var/lib/eden-sandbox" || value.Target === "/var/lib/eden-sandbox")) {
      value.Type = "bind"; value.Source = "/eden-validation-disallowed"; changed = true;
    }
    for (const child of Object.values(value)) change(child);
  };
  const value = JSON.parse(output); change(value); assert.ok(changed, "The selected helper inspection did not contain its mount boundary.");
  output = JSON.stringify(value) + "\n";
}
if (fault === "short-id") output = output.trim().slice(0, 12) + "\n";
if (fault === "wrong-id") output = "f".repeat(64) + "\n";
if (fault === "empty-id") output = "";
if (fault === "engine-drift") output = output.replace(config.engineId, "changed-engine-for-validation");
if (fault === "birth-mismatch") {
  const change = (value) => {
    if (value && typeof value === "object") {
      if (Object.hasOwn(value, "dev.eden.birth")) value["dev.eden.birth"] = "0".repeat(32);
      for (const child of Object.values(value)) change(child);
    }
  };
  const value = JSON.parse(output); change(value); output = JSON.stringify(value) + "\n";
}
process.stdout.write(output);
process.stderr.write(stderr);
process.exitCode = status;

/* global AbortController, AbortSignal, Buffer, clearTimeout, console, fetch, process, setTimeout, TextDecoder, URL */

// Live validation of the AWS target on real AWS, through the public CLI only: preflight, deploy, one message
// to the model with a marker, update, secrets change, server reboot, backup, mutation, restore, destroy twice.
// Nothing exists outside the target: no probe server. The name-uniqueness premise is proven against the
// target's own instance and IP after the deploy, by asking Lightsail for a second one of each.
//
//   node validation/live-aws/run.mjs --account <12 digits> --region us-east-1 --profile eden-test --env-file <file>
//
// The env file holds AI_GATEWAY_API_KEY=<key>. The account and region are compared with STS before any write
// and never printed; --profile is the profile the CLI is told to use. A full run takes well under an hour:
// the $12/month instance prorates to cents, far under the approved one-dollar ceiling. See docs/validation.md.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const usage = "Usage: node validation/live-aws/run.mjs --account <12 digits> --region <region> --profile <name> --env-file <path>\n" +
  "The env file must hold AI_GATEWAY_API_KEY=<key>. The expected account and region are compared with STS before any\n" +
  "write; the account is never printed. --profile is required and is the profile the CLI uses.";
const inputFailure = (message) => { console.error(message + "\n\n" + usage); process.exit(2); };
const options = {};
for (let index = 2; index < process.argv.length; index++) {
  const argument = process.argv[index];
  if (["--account", "--region", "--profile", "--env-file"].includes(argument) && process.argv[index + 1] !== undefined) {
    options[argument.slice(2)] = process.argv[++index];
  } else if (argument === "--help" || argument === "-h") { console.log(usage); process.exit(0); }
  else inputFailure("Unknown or incomplete option; pass --account, --region, --profile and --env-file each as separate arguments.");
}
for (const [key, pattern, message] of [
  ["account", /^\d{12}$/u, "--account must be the expected 12-digit AWS account."],
  ["region", /^(?:[a-z]{2}|eusc)(?:-[a-z][a-z0-9]*)+-[1-9]\d*$/u, "--region must be an AWS region name, for example us-east-1."],
  ["profile", /^[A-Za-z0-9][A-Za-z0-9 ._+=,@-]{0,127}$/u, "--profile must name the validation AWS profile."],
]) if (!pattern.test(options[key] ?? "")) inputFailure(message);
if (typeof options["env-file"] !== "string" || !existsSync(options["env-file"])) inputFailure("--env-file must be a readable file holding AI_GATEWAY_API_KEY=<key>.");
if ((process.env.AWS_ACCOUNT ?? "").trim() !== "" && process.env.AWS_ACCOUNT !== options.account) {
  inputFailure("AWS_ACCOUNT in the environment disagrees with --account; unset it or pass the same value.");
}
const account = options.account, region = options.region, profile = options.profile;
const modelKey = (readFileSync(options["env-file"], "utf8").split(/\r?\n/u)
  .find((line) => line.startsWith("AI_GATEWAY_API_KEY=")) ?? "AI_GATEWAY_API_KEY=").slice("AI_GATEWAY_API_KEY=".length).trim();
if (modelKey.length === 0) inputFailure(options["env-file"] + " has no AI_GATEWAY_API_KEY=<key> line.");

const repo = fileURLToPath(new URL("../..", import.meta.url)); const cli = join(repo, "packages", "cli", "dist", "index.js");
// The AWS SDK versions are the CLI's own dependencies: the harness tests what Eden ships, never a second copy.
const require = createRequire(join(repo, "packages", "cli", "package.json")); const lsModule = require("@aws-sdk/client-lightsail");
const stsModule = require("@aws-sdk/client-sts");
const { fromIni } = require("@aws-sdk/credential-provider-ini");

const name = "edenlive" + randomBytes(4).toString("hex"); // 8 hex chars, inside Lightsail's name rules
const instanceName = `eden-${name}-preview`, staticIpName = `${instanceName}-ip`;
const tokens = { original: randomBytes(24).toString("hex"), rotated: randomBytes(24).toString("hex") };
const secrets = [modelKey, tokens.original, tokens.rotated, account]; const steps = [];
const summary = { ok: false, target: "aws", name, region, steps, cleanup: { ok: false } };
const startTime = Date.now(), deadline = startTime + 90 * 60_000;
let scratch, project, cliEnv, ls, origin, ipv4, baseline, interrupted = false, deployStarted = false, destroyDone = false;
// Handlers stay installed for the process's whole life: a second or third Ctrl-C never bypasses cleanup.
// Writes already in flight settle; every further AWS write refuses once the run is interrupted.
process.on("SIGINT", () => { interrupted = true; });
process.on("SIGTERM", () => { interrupted = true; });

const redact = (message) => secrets.reduce((text, value) => text.replaceAll(value, "[redacted]"), String(message));
const edenFix = "Read the eden error object, fix the cause its remediation names, and rerun the harness.";
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const object = (value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : {});
const errorText = (error) => `${object(error).name ?? error?.name ?? ""} ${error?.message ?? ""}`;

async function step(id, remediation, operation) {
  const start = Date.now(); const seconds = () => Math.round((Date.now() - start) / 100) / 10;
  const print = (mark) => console.error(`${mark} ${id.toLowerCase()} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
  try {
    assert(!interrupted && Date.now() < deadline, "The run was interrupted or exceeded its 90-minute ceiling."); const result = await operation();
    assert(!interrupted, "The run was interrupted.");
    steps.push({ step: id.toLowerCase(), ok: true, seconds: seconds() }); print("✓");
    return result;
  } catch (error) {
    steps.push({ step: id.toLowerCase(), ok: false, code: "AWS_LIVE_" + id, seconds: seconds() }); print("✗");
    summary.error = { code: "AWS_LIVE_" + id, message: redact(error instanceof Error ? error.message : String(error)), remediation };
    throw error;
  }
}

function run(file, args, { cwd, env, timeout = 600_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    // Every child leads its own process group: a terminal Ctrl-C reaches the harness's whole foreground
    // group only, so an in-flight deploy settles instead of dying mid-write, and the cleanup destroy is
    // never in the group the signal hits. Interrupting is a flag, never a forwarded signal.
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const stdout = [], stderr = []; const killer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", (chunk) => stdout.push(chunk)); child.stderr.on("data", (chunk) => stderr.push(chunk)); child.on("error", rejectPromise);
    // Completion is exit plus both streams ended, with a short grace after exit: a stuck pipe must never hang the run.
    let exited = null, outEnded = false, errEnded = false, grace;
    const finish = () => {
      clearTimeout(killer); clearTimeout(grace);
      const [exit, signal] = exited ?? [null, null];
      resolvePromise({ exit, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
    };
    const maybeFinish = () => { if (exited !== null && outEnded && errEnded) finish(); };
    child.on("exit", (exit, signal) => { exited = [exit, signal]; grace = setTimeout(finish, 5_000); maybeFinish(); });
    child.stdout.on("end", () => { outEnded = true; maybeFinish(); });
    child.stderr.on("end", () => { errEnded = true; maybeFinish(); });
  });
}

// One eden command through the public CLI, asserting the one-JSON-object contract: exactly one object on
// stdout, ok in step with the exit code, secrets nowhere. The CLI sees the same named profile the harness
// verified: it is passed explicitly and ambient AWS_PROFILE never reaches the child.
async function eden(command, extra = []) {
  const result = await run(process.execPath, [
    cli, command, "--target", "aws", "--project", project, "--env", "preview", "--name", name,
    "--region", region, "--profile", profile, "--json", ...extra,
  ], { cwd: project, env: cliEnv, timeout: 2_400_000 });
  for (const value of secrets) assert(!(result.stdout + result.stderr).includes(value), "A runtime secret appeared in Eden's output.");
  assert(result.exit === 0 || result.exit === 1, `eden ${command} did not exit 0 or 1 (exit ${result.exit}, signal ${result.signal ?? "none"}).`);
  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    throw new Error(`eden ${command} stdout was not exactly one JSON object: ${redact(result.stdout.slice(0, 300))}`);
  }
  assert(json && typeof json === "object" && !Array.isArray(json) && json.command === "eden " + command &&
    json.target === "aws" && json.environment === "preview" && json.name === name &&
    Array.isArray(json.checks) && Array.isArray(json.warnings) && json.ok === (result.exit === 0),
  `eden ${command} emitted an unexpected AWS result or a status that disagrees with its exit code.`);
  return json;
}

// The harness's own AWS access: same profile, same SDK, same pinned identity and the same endpoint hygiene
// as the CLI — configured endpoint URLs are ignored, never honored. Every send is bounded by an abort
// deadline, so a stalled AWS request cannot outwait the run. An interrupted run settles the write in flight
// and refuses every further one, so a Ctrl-C can never start a new mutation. The 90-minute ceiling guards
// writes only: cleanup absence reads always run, inside the cleanup's own budget.
function lsSend(Command, input, { write = false, force = false } = {}) {
  assert(force || !interrupted || !write, "The run was interrupted; no further AWS write is made.");
  if (write) assert(Date.now() < deadline, "The run exceeded its 90-minute ceiling.");
  return ls.send(new Command(input), { abortSignal: AbortSignal.timeout(30_000) });
}

async function readEntity(Command, input, key) {
  try {
    return object((await lsSend(Command, input))[key]);
  } catch (error) {
    if (/not\s*found|does not exist|NotFoundException/iu.test(errorText(error))) return undefined;
    throw error;
  }
}
const readInstance = () => readEntity(lsModule.GetInstanceCommand, { instanceName }, "instance");
const readStaticIp = () => readEntity(lsModule.GetStaticIpCommand, { staticIpName }, "staticIp");

// Reads only: the account-wide inventory is the fence that makes an accidental extra resource visible,
// compared by name — counts would hide a swap. Snapshots bill too, so they ride the same fence. Names of
// resources the run itself created are the only ones ever printed, and only when they outlive cleanup.
async function inventory() {
  const names = async (Command, key) => {
    const found = [];
    let token;
    for (;;) {
      const page = await lsSend(Command, token === undefined ? {} : { pageToken: token });
      for (const row of Array.isArray(page[key]) ? page[key] : []) {
        if (typeof row?.name === "string") found.push(row.name);
      }
      token = typeof page.nextPageToken === "string" && page.nextPageToken !== "" ? page.nextPageToken : undefined;
      if (token === undefined) return found.sort();
    }
  };
  return {
    instances: await names(lsModule.GetInstancesCommand, "instances"),
    ips: await names(lsModule.GetStaticIpsCommand, "staticIps"),
    snapshots: await names(lsModule.GetInstanceSnapshotsCommand, "instanceSnapshots"),
  };
}

// The recorded state the deploy left in the project: the only proof a direct write may target this server.
// The harness verifies the live instance against it before touching the firewall or opening ssh.
function targetRecord() {
  const path = join(project, ".eden", "eve-deploy", "providers", "lightsail", "targets", `preview-${name}`, "target.json");
  assert(existsSync(path), "The project lost the Lightsail target record; the server is not proven.");
  const record = JSON.parse(readFileSync(path, "utf8"));
  assert(typeof record.birth === "string" && typeof record.instanceArn === "string" &&
    typeof record.staticIpArn === "string" && typeof record.publicIp === "string" && record.publicIp === ipv4,
    "The Lightsail target record does not pin the birth value, both ARNs and the recorded address.");
  return record;
}

async function verifyRecordedServer() {
  const record = targetRecord(); const instance = await readInstance();
  const tags = {};
  for (const tag of Array.isArray(instance?.tags) ? instance.tags : []) {
    if (typeof tag?.key === "string" && typeof tag.value === "string") tags[tag.key] = tag.value;
  }
  assert(instance !== undefined && instance.name === instanceName && instance.arn === record.instanceArn &&
    tags["eden-birth"] === record.birth && object(instance.state).name === "running" && instance.publicIpAddress === ipv4,
  "The live instance is not the recorded server (name, ARN, birth tag, state or address differ); nothing is written.");
  const ip = await readStaticIp();
  assert(ip !== undefined && ip.arn === record.staticIpArn && ip.isAttached === true && ip.attachedTo === instanceName,
    "The live static IP is not the recorded attached address; nothing is written.");
}

// The whole firewall set in one shape, for writes and for read-back comparison.
const firewallSet = (caller) => [
  { fromPort: 80, toPort: 80, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
  { fromPort: 443, toPort: 443, protocol: "tcp", cidrs: ["0.0.0.0/0"], ipv6Cidrs: ["::/0"] },
  ...(caller === undefined ? [] : [{ fromPort: 22, toPort: 22, protocol: "tcp", cidrs: [`${caller}/32`] }]),
];

async function firewallReadBack(caller) {
  // Reads back until the whole set matches: 80 and 443 to the world, 22 exactly for the caller or absent.
  const normalize = (ports) => ports.map((row) => `${row.fromPort}:${[...row.cidrs ?? []].sort().join(",")}|${[...row.ipv6Cidrs ?? []].sort().join(",")}`)
    .sort().join(";");
  const wanted = normalize(firewallSet(caller)); const end = Date.now() + 60_000;
  for (;;) {
    const instance = await readInstance();
    assert(instance !== undefined && instance.name === instanceName, "The recorded server vanished while its firewall was read back.");
    if (normalize(Array.isArray(object(instance.networking).ports) ? object(instance.networking).ports : []) === wanted) return;
    assert(Date.now() < end, `The firewall never read back the intended set (22 ${caller === undefined ? "closed" : "open for the caller"}).`);
    await sleep(2_000);
  }
}

// One ssh exchange inside the open-and-close firewall cycle. The closure is always written and always read
// back, even when ssh or the write fails. Read-only commands retry the connection drops of a server going
// down; the reboot trigger itself ends in exactly such a drop, so it must never be retried.
async function withSsh(caller, command, { readOnly = false } = {}) {
  await verifyRecordedServer();
  await lsSend(lsModule.PutInstancePublicPortsCommand, { instanceName, portInfos: firewallSet(caller) }, { write: true });
  try {
    await firewallReadBack(caller);
    const details = object((await lsSend(lsModule.GetInstanceAccessDetailsCommand, { instanceName })).accessDetails);
    assert(details.username === "ubuntu" && typeof details.privateKey === "string" && typeof details.certKey === "string" &&
      Array.isArray(details.hostKeys) && details.hostKeys.length > 0, "AWS returned unusable SSH access details.");
    const sessionDir = await mkdtemp(join(tmpdir(), "eden-live-aws-ssh-"));
    try {
      await writeFile(join(sessionDir, "key"), details.privateKey, { mode: 0o600 });
      await writeFile(join(sessionDir, "key-cert.pub"), details.certKey, { mode: 0o600 });
      // The API's host public key is bare base64 without the algorithm prefix; the line is rebuilt.
      await writeFile(join(sessionDir, "known_hosts"),
        details.hostKeys.map((row) => `${ipv4} ${row.algorithm} ${row.publicKey}`).join("\n") + "\n", { mode: 0o600 });
      const end = Date.now() + 120_000;
      for (;;) {
        const attempt = await run("ssh", [
          "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
          "-o", `UserKnownHostsFile=${join(sessionDir, "known_hosts")}`, "-o", "GlobalKnownHostsFile=/dev/null",
          "-o", "KnownHostsCommand=none", "-o", `IdentityFile=${join(sessionDir, "key")}`,
          "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10", "-p", "22", `ubuntu@${ipv4}`, ...command,
        ], { env: cliEnv, timeout: 30_000 });
        const unreachable = /timed out|Connection refused|Permission denied|Host key verification failed/iu.test(attempt.stderr);
        const dropped = readOnly && /Connection closed|Connection reset/iu.test(attempt.stderr) && attempt.exit !== 0;
        if ((!unreachable && !dropped) || attempt.exit === 0) return attempt;
        // The last non-empty line says why ssh failed; the first is noise like the missing-command complaint
        // macOS prints for /bin/true, which hid the real reason in a live run.
        const lastLine = attempt.stderr.trim().split("\n").filter((line) => line.trim() !== "").at(-1) ?? "";
        assert(Date.now() < end, `ssh never reached the server: ${lastLine.slice(0, 160)}`);
        await sleep(3_000);
      }
    } finally {
      await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    // The close is a write an interrupted run still performs — leaving 22 open is the worse outcome — but only
    // onto the recorded server: the identity is verified again before the write, and if it no longer matches,
    // nothing is written (a replacement under the same name must never be touched).
    const verified = await verifyRecordedServer().then(() => true, () => false);
    if (verified) {
      await lsSend(lsModule.PutInstancePublicPortsCommand, { instanceName, portInfos: firewallSet(undefined) }, { write: true, force: true });
      await firewallReadBack(undefined);
    }
  }
}

async function health() {
  const response = await fetch(origin + "/eve/v1/health", { redirect: "error", signal: AbortSignal.timeout(8_000) });
  const body = JSON.parse(await response.text());
  assert(response.ok && body?.ok === true && body.status === "ready", `Eve did not report ready health (HTTP ${response.status}).`);
}

const authorized = (token) => ({ authorization: "Bearer " + token, "content-type": "application/json" });

async function admit(token, expected) {
  const response = await fetch(origin + "/eve/v1/session", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    ...(token === undefined ? {} : { headers: { authorization: "Bearer " + token } }),
  });
  assert(response.status === expected, `Expected HTTP ${expected} from session admission, got ${response.status}.`);
  if (expected !== 202) return undefined;
  const { sessionId } = JSON.parse(await response.text());
  assert(typeof sessionId === "string" && /^wrun_[A-Z0-9]+$/iu.test(sessionId), "Session admission did not return a valid wrun_ id.");
  return sessionId;
}

// The stream replays the whole session from the start and then follows it live — it is the database's copy
// of what the model did, and it does not close. readStreamFacts consumes it incrementally with a bounded
// lease: closing the read is the caller's end, never the server's.
async function readStreamFacts(sessionId, token, accept, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), Math.max(1_000, end - Date.now()));
    try {
      const response = await fetch(`${origin}/eve/v1/session/${sessionId}/stream`, {
        headers: authorized(token ?? tokens.original), signal: control.signal,
      });
      if (response.status !== 200) {
        control.abort();
        await sleep(2_000);
        continue;
      }
      const decoder = new TextDecoder();
      let buffered = "";
      for await (const chunk of response.body) {
        buffered += decoder.decode(chunk, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop();
        for (const line of lines) {
          if (!line.includes('"facts"')) continue;
          for (const fact of JSON.parse(line).facts) {
            if (accept(fact) === true) return;
          }
        }
      }
    } catch (error) {
      if (!control.signal.aborted && !/terminated|fetch failed|ECONNRESET/u.test(String(error?.cause ?? error))) throw error;
    } finally {
      clearTimeout(timer);
      control.abort();
    }
    await sleep(2_000);
  }
  throw new Error("The stream did not produce the expected facts in time.");
}

// Reads the stream until the turn for deliveryId settles; the proof is the tool's own output, never the
// model's wording. A model that ignores the request gets two more tries.
async function readTurn(sessionId, deliveryId, token, timeoutMs = 240_000) {
  const turn = { turnId: undefined, calls: [], outcome: undefined, errors: [], ended: false };
  await readStreamFacts(sessionId, token, (fact) => {
    const data = fact.data ?? {};
    if (fact.type === "turn.started" && data.cause?.deliveryId === deliveryId) turn.turnId = data.turnId;
    if (fact.type === "session.ended") turn.ended = true;
    if (data.error?.message !== undefined && !turn.errors.includes(data.error.message)) turn.errors.push(data.error.message);
    if (turn.turnId === undefined || fact.scope?.turnId !== turn.turnId) return false;
    if (fact.type === "call.requested" && typeof data.callId === "string") {
      turn.calls.push({ callId: data.callId, capability: data.capability, input: data.input ?? {}, output: {} });
    }
    if (fact.type === "call.settled") {
      const call = turn.calls.find((entry) => entry.callId === data.callId) ?? turn.calls.at(-1);
      if (call !== undefined) call.output = data.output ?? {};
    }
    if (fact.type === "turn.settled") turn.outcome = data.outcome;
    return turn.outcome !== undefined;
  }, timeoutMs);
  return turn;
}

// One full pass over the stream's replayed history: follow=false is Eve's bounded read, which closes after
// replaying the past — the right shape for the marker checks after a disruption.
async function streamText(sessionId, token) {
  const response = await fetch(`${origin}/eve/v1/session/${sessionId}/stream?follow=false`, {
    headers: authorized(token ?? tokens.original), signal: AbortSignal.timeout(20_000),
  });
  assert(response.status === 200, `The bounded session stream returned HTTP ${response.status}.`);
  return response.text();
}

async function toolTurn(sessionId, message, accept, token) {
  let last = "", id = sessionId;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(origin + "/eve/v1/session" + (id === undefined ? "" : "/" + id), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: authorized(token ?? tokens.original), body: JSON.stringify({ message }),
    });
    const admitted = JSON.parse(await response.text());
    assert(response.status === 202 && typeof admitted.sessionId === "string" && typeof admitted.deliveryId === "string",
      `Expected HTTP 202 with a sessionId from a message post, got ${response.status}.`);
    if (id !== undefined) assert(admitted.sessionId === id, "The session ID changed between posts.");
    id = admitted.sessionId; const turn = await readTurn(id, admitted.deliveryId, token);
    const proof = turn.calls.map((call) => accept({ input: call.input, output: call.output })).find((value) => value !== undefined);
    if (turn.outcome === "completed" && proof !== undefined) return { ...turn, sessionId: id, proof };
    last = `outcome ${turn.outcome}, errors ${JSON.stringify(turn.errors)}, results ${JSON.stringify(turn.calls).slice(0, 300)}`;
    if (turn.ended) {
      assert(sessionId === undefined, `Session ${sessionId} ended. Last: ${last}`);
      id = undefined;
    }
  }
  throw new Error("No turn produced the expected tool result. Last: " + last);
}

// The proof accepts only a call whose REQUESTED input is exactly the command the message dictated, correlated
// to its settled output by call id: an echo, a paraphrase or a recreated file does not prove the state.
const bashPrints = (command, text) => (call) =>
  typeof call.input?.command === "string" && call.input.command.trim() === command &&
  call.output?.exitCode === 0 && typeof call.output?.stdout === "string" && call.output.stdout.includes(text) ? text : undefined;

const markerFile = "/workspace/live-check-marker";
const m1 = "edenlive-m1-" + randomBytes(8).toString("hex"), m2 = "edenlive-m2-" + randomBytes(8).toString("hex");
const writeFileCommand = (marker) => "echo " + marker + " > " + markerFile + " && cat " + markerFile;
const catFileCommand = "cat " + markerFile;
const writeFileTurn = (marker) => "Use the bash tool to run exactly this command: " + writeFileCommand(marker) + "\nThen reply with the file content.";
const catFileTurn = "Use the bash tool to run exactly this command: " + catFileCommand + "\nThen reply with the file content.";

// The proof after a disruption: the database replays the first turn's marker exactly once and the file reads
// back its expected content through a fresh model turn.
async function proveState(sessionId, expectFile, { absentMarker, token } = {}) {
  const stream = await streamText(sessionId, token);
  assert(stream.includes(m1), "The session stream lost the first marker turn; the database state is broken.");
  if (absentMarker !== undefined) {
    assert(!stream.includes(absentMarker), "The session stream still carries the post-backup turn; the restore did not restore the database.");
  }
  const turn = await toolTurn(sessionId, catFileTurn, bashPrints(catFileCommand, expectFile), token);
  assert(turn.sessionId === sessionId, "The marker-file read opened a new session.");
}

// Health is polled once a second while work runs; the longest contiguous failing window is the
// agent-offline duration users care about. watching() wraps one disruption in that measurement.
async function watching(operation) {
  const stop = { done: false };
  const state = { longestMs: 0, samples: 0 };
  const loop = (async () => {
    let failingSince;
    while (!stop.done) {
      let up = false;
      try {
        up = (await fetch(origin + "/eve/v1/health", { redirect: "error", signal: AbortSignal.timeout(5_000) })).ok;
      } catch { up = false; }
      state.samples += 1;
      if (!up && failingSince === undefined) failingSince = Date.now();
      if (up && failingSince !== undefined) {
        state.longestMs = Math.max(state.longestMs, Date.now() - failingSince); failingSince = undefined;
      }
      await sleep(1_000);
    }
    if (failingSince !== undefined) state.longestMs = Math.max(state.longestMs, Date.now() - failingSince);
  })();
  try {
    return { result: await operation(), state };
  } finally {
    stop.done = true; await loop;
  }
}

function ipv4Pattern(value) {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255 && (part === "0" || !part.startsWith("0")));
}

try {
  await step("SETUP", "Install and build the workspace, sign in the validation profile, and free the disk space docs/validation.md lists.", async () => {
    assert(existsSync(cli), "Build the workspace with pnpm run build first."); scratch = realpathSync(mkdtempSync(join(tmpdir(), "eden-live-aws-")));
    project = join(scratch, "project"); mkdirSync(join(scratch, "tmp"));
    cpSync(join(repo, "validation", "eve-compat", "latest"), project, {
      recursive: true,
      filter: (path) => !["node_modules", ".eden", ".eve"].includes(path.split("/").at(-1)),
    });
    // The child keeps the real HOME so the named profile, its config and its SSO cache resolve exactly as they
    // do for the harness. Ambient profile selection, endpoint overrides, proxies and loose TLS never reach it:
    // the CLI refuses them, and the harness refuses to test a CLI they could corrupt.
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) {
      if (/^(?:(?:https?|all|no)_proxy|node_use_(?:env_)?proxy)$/iu.test(key) ||
          /^(?:AWS_ENDPOINT_URL(?:_|$)|AWS_EC2_METADATA_SERVICE_ENDPOINT$|^NODE_TLS_REJECT_UNAUTHORIZED$)/u.test(key) ||
          key === "AWS_PROFILE" || key === "AWS_DEFAULT_PROFILE") {
        delete environment[key];
      }
    }
    cliEnv = { ...environment, TMPDIR: join(scratch, "tmp"), TMP: join(scratch, "tmp"), TEMP: join(scratch, "tmp"), EDEN_TELEMETRY: "off" };
    assert(cliEnv.AWS_PROFILE === undefined, "AWS_PROFILE must not reach Eden.");
    assert(typeof cliEnv.HOME === "string" && cliEnv.HOME.length > 0, "HOME is required for the AWS profile files.");
    // The Mac this runs on has little disk: the build needs room for the project copy, two image builds inside
    // the Docker VM and the image transfer staging. 3 GiB free on the workspace filesystem is the floor.
    const free = statfsSync(scratch).bfree * statfsSync(scratch).bsize;
    assert(free >= 3 * 1024 ** 3, `Only ${Math.round(free / 1024 ** 3)} GiB free; free at least 3 GiB before running.`);
    assert((await run("ssh", ["-V"], { env: cliEnv, timeout: 10_000 })).exit === 0, "A local ssh client is required.");
    assert((await run("docker", ["version", "--format", "{{.Server.Version}}"], { env: cliEnv, timeout: 30_000 })).exit === 0,
      "A running local Docker engine is required for the image build.");
    // The one identity decision of the run: the named profile, verified through STS before any write, compared
    // with the expected account and never printed. The CLI receives the same profile name on every command.
    const credentials = fromIni({ profile });
    await credentials();
    // The same client configuration the CLI uses, so the harness can never verify one endpoint while the
    // CLI writes to another.
    const clientConfig = {
      region, credentials, ignoreConfiguredEndpointUrls: true, useDualstackEndpoint: false, useFipsEndpoint: false,
      maxAttempts: 1, requestHandler: { connectionTimeout: 5_000, requestTimeout: 15_000 },
    };
    ls = new lsModule.LightsailClient(clientConfig);
    const identity = await new stsModule.STSClient(clientConfig).send(new stsModule.GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(20_000) });
    assert(identity.Account === account, "The profile's credentials do not belong to the expected account; nothing was written.");
    baseline = await inventory();
  });

  await step("PREFLIGHT", edenFix, async () => {
    writeFileSync(join(scratch, "runtime.env"), `AI_GATEWAY_API_KEY=${modelKey}\nEVE_COMPAT_AUTH_TOKEN=${tokens.original}\n`, { mode: 0o600 });
    const result = await eden("preflight", ["--env-file", join(scratch, "runtime.env")]);
    assert(result.ok, `eden refused preflight (${result.error?.code ?? "unknown"}): ${redact(result.error?.message ?? "")}`);
    const price = result.checks.find((entry) => entry.id === "AWS-PRICE" && entry.status === "passed");
    assert(price !== undefined, "Preflight did not print the price of what a first deploy creates.");
    console.error("  price: " + redact(typeof price.message === "string" ? price.message : JSON.stringify(price)));
  });

  const envFile = join(scratch, "runtime.env"); const rotatedEnvFile = join(scratch, "runtime-rotated.env");
  writeFileSync(rotatedEnvFile, `AI_GATEWAY_API_KEY=${modelKey}\nEVE_COMPAT_AUTH_TOKEN=${tokens.rotated}\nFEATURE_ENABLED=1\n`, { mode: 0o600 });

  let first;
  await step("DEPLOY", edenFix, async () => {
    deployStarted = true; first = await eden("deploy", ["--env-file", envFile]);
    assert(first.ok, `eden refused the first deploy (${first.error?.code ?? "unknown"}): ${redact(first.error?.message ?? "")}`);
    assert(first.deployment?.status === "deployed", "The first deploy did not report deployed.");
    // The whole address is parsed strictly: <ipv4>.sslip.io exactly, every octet 0-255 without padding.
    const host = /^https:\/\/((?:\d{1,3}\.){3}\d{1,3})\.sslip\.io$/u.exec(first.deployment.origin ?? "")?.[1];
    assert(host !== undefined && ipv4Pattern(host), `The origin is not the sslip.io form: ${first.deployment?.origin ?? "absent"}.`);
    ipv4 = host; origin = first.deployment.origin; assert(typeof first.deployment.imageId === "string", "The deploy did not report an image id.");
    assert(targetRecord().publicIp === ipv4, "The recorded address is not the deployed origin's address.");
  });

  await step("DUP_REFUSAL", "Lightsail must refuse duplicate names; investigate the account before any further run.", async () => {
    // The premise the ownership model stands on, proven against the target's own names after they exist:
    // a second server and a second address under the exact same names must be refused as duplicates. Both
    // requests are otherwise valid (zone, blueprint, bundle), so the refusal can only be the name. An
    // unexpected acceptance means the premise is broken: the run stops and keeps everything, and cleanup
    // names the resource without deleting it — it is not the recorded server.
    const duplicateError = (error) =>
      /AlreadyExists/iu.test(errorText(error)) ||
      (/InvalidInputValue/iu.test(errorText(error)) && /already\s+exist/iu.test(errorText(error))) ||
      (/InvalidInputException/iu.test(errorText(error)) && /already in use/iu.test(errorText(error)));
    // The probes are functions called inside the loop, one after the other: started eagerly in the array,
    // a refusal of the second while the first is still in flight would be an unhandled rejection that exits
    // the process without cleanup and leaves the server billing.
    for (const [kind, send] of [
      ["instance", () => lsSend(lsModule.CreateInstancesCommand, {
        instanceNames: [instanceName], availabilityZone: region + "a", blueprintId: "ubuntu_24_04", bundleId: "small_3_0",
      }, { write: true })],
      ["static IP", () => lsSend(lsModule.AllocateStaticIpCommand, { staticIpName }, { write: true })],
    ]) {
      try {
        await send();
        throw new Error(`accepted-${kind}`);
      } catch (error) {
        if (error?.message === `accepted-${kind}`) {
          throw new Error(`Lightsail accepted a second ${kind} under the target's own name; the ownership premise is broken. ` +
            `The project stays and the duplicate is named in the cleanup report; it is not removed.`);
        }
        assert(duplicateError(error),
          `The duplicate-${kind} refusal was not a recognized Lightsail name-conflict error: ` +
          `${redact(error?.name ?? "unknown")}: ${redact(error?.message ?? "no message")}`);
        // AWS's real refusal text goes on the record exactly as AWS worded
        // it: the premise stands on what Lightsail actually says, and a
        // wording change is visible in the next run's output.
        console.error(`  duplicate-${kind} refusal: ${redact(error?.name ?? "unknown")}: ${redact(error?.message ?? "no message")}`);
      }
    }
  });

  let sessionId;
  await step("TALK", "Check the deployment's health and auth behavior by hand, then destroy with the printed command.", async () => {
    // health() is HTTPS from outside with the publicly trusted certificate: any TLS failure fails the step.
    await health(); await admit(undefined, 401); sessionId = await admit(tokens.original, 202);
    assert(sessionId !== undefined, "Session admission failed.");
    // One real message to the model with a marker: the agent writes the marker into the session's file through
    // its bash tool. The proof is the tool's own output. Admission already proved the included Postgres.
    const turn = await toolTurn(sessionId, writeFileTurn(m1), bashPrints(writeFileCommand(m1), m1));
    assert(turn.sessionId === sessionId, "The marker turn opened a different session.");
  });

  let second;
  await step("UPDATE", edenFix, async () => {
    writeFileSync(join(project, "agent", "instructions.md"),
      readFileSync(join(project, "agent", "instructions.md"), "utf8") + "\nValidation update marker.\n");
    const measured = await watching(() => eden("deploy", ["--env-file", envFile])); second = measured.result;
    assert(second.ok, `eden refused the update (${second.error?.code ?? "unknown"}): ${redact(second.error?.message ?? "")}`);
    assert(second.deployment?.status === "updated", `The update reported ${second.deployment?.status ?? "nothing"} instead of updated.`);
    assert(second.deployment.origin === first.deployment.origin, "The update changed the origin.");
    assert(second.deployment.imageId !== first.deployment.imageId, "The update kept the same image id; the project change did not rebuild.");
    summary.update = { offlineSeconds: Math.round(measured.state.longestMs / 100) / 10, samples: measured.state.samples };
    await health(); await proveState(sessionId, m1);
  });

  await step("SECRETS", edenFix, async () => {
    const rotated = await eden("deploy", ["--env-file", rotatedEnvFile]);
    assert(rotated.ok, `eden refused the secrets-change deploy (${rotated.error?.code ?? "unknown"}).`);
    assert(rotated.deployment?.origin === origin, "The secrets-change deploy changed the origin."); await health(); await admit(tokens.original, 401);
    assert(await admit(tokens.rotated, 202) !== undefined, "Session admission with the rotated token failed.");
  });

  await step("REBOOT", "Open the Lightsail console, reboot the instance by hand, and check the firewall ports.", async () => {
    // Only actions the documented deploy policy already grants: open 22 for the caller, short-lived ssh
    // credentials, sudo reboot, close 22. A reboot counts only when a NEW boot id is read back over ssh.
    const reply = await fetch("https://checkip.amazonaws.com", { signal: AbortSignal.timeout(10_000) });
    const caller = (await reply.text()).trim();
    assert(ipv4Pattern(caller), `checkip.amazonaws.com did not return the caller's IPv4: ${caller.slice(0, 60)}`);
    const before = await withSsh(caller, ["cat", "/proc/sys/kernel/random/boot_id"], { readOnly: true });
    const bootIdBefore = before.stdout.trim();
    assert(/^[0-9a-f-]{36}$/iu.test(bootIdBefore), `No boot id before the reboot: ${bootIdBefore.slice(0, 80)}`);
    // The outage measurement spans the whole reboot, not just the trigger: health can still answer in the
    // first seconds after sudo reboot, before the server actually goes down.
    const stop = { done: false };
    const state = { longestMs: 0, samples: 0 };
    const sampling = (async () => {
      let failingSince;
      while (!stop.done) {
        let up = false;
        try {
          up = (await fetch(origin + "/eve/v1/health", { redirect: "error", signal: AbortSignal.timeout(5_000) })).ok;
        } catch { up = false; }
        state.samples += 1;
        if (!up && failingSince === undefined) failingSince = Date.now();
        if (up && failingSince !== undefined) {
          state.longestMs = Math.max(state.longestMs, Date.now() - failingSince); failingSince = undefined;
        }
        await sleep(1_000);
      }
      if (failingSince !== undefined) state.longestMs = Math.max(state.longestMs, Date.now() - failingSince);
    })();
    try {
      await withSsh(caller, ["sudo", "reboot"]);
      // Recovery within the same ten minutes: a different boot id read back over ssh proves the reboot
      // happened, and health ready proves the agent serves again. Both are required; the first successes
      // while the server is still going down settle nothing.
      const end = Date.now() + 600_000;
      let newBootId, healthy = false;
      for (;;) {
        if (newBootId === undefined) {
          const reading = await withSsh(caller, ["cat", "/proc/sys/kernel/random/boot_id"], { readOnly: true }).catch(() => undefined);
          if (reading !== undefined && reading.exit === 0 && /^[0-9a-f-]{36}$/iu.test(reading.stdout.trim()) && reading.stdout.trim() !== bootIdBefore) {
            newBootId = reading.stdout.trim();
          }
        }
        if (newBootId !== undefined && !healthy) healthy = await health().then(() => true, () => false);
        if (newBootId !== undefined && healthy) break;
        assert(Date.now() < end, "The agent did not come back with a new boot id within ten minutes of the reboot.");
        await sleep(3_000);
      }
    } finally {
      stop.done = true;
      await sampling;
    }
    summary.reboot = { offlineSeconds: Math.round(state.longestMs / 100) / 10, samples: state.samples };
    const instance = await readInstance();
    assert(instance !== undefined && object(instance.state).name === "running", "The instance is not running after the reboot.");
    await proveState(sessionId, m1, { token: tokens.rotated });
  });

  let pair;
  await step("BACKUP", edenFix, async () => {
    // The backup stops the agent for the pairing, like the update's swap: the
    // outage is measured the same way, and ok must mean the agent answers
    // again — the step proves health after the command reports done.
    const measured = await watching(() => eden("backup", []));
    const backup = measured.result;
    assert(backup.ok, `eden refused the backup (${backup.error?.code ?? "unknown"}): ${redact(backup.error?.message ?? "")}`);
    assert(typeof backup.backup?.pair === "string" && backup.backup.pair.length > 0, "The backup did not report its pair.");
    assert(Array.isArray(backup.backup.pairs) && backup.backup.pairs.includes(backup.backup.pair), "The backup pair is not in the retained list.");
    summary.backup = { offlineSeconds: Math.round(measured.state.longestMs / 100) / 10, samples: measured.state.samples };
    pair = backup.backup.pair;
    await health();
  });

  await step("MUTATE", "The mutation step only changes what the backup captured; investigate the session.", async () => {
    // Between backup and restore BOTH halves change: the session file gets a new marker and the conversation
    // gets a new turn. A restore that does nothing — or restores one half without the other — fails the step.
    const turn = await toolTurn(sessionId, writeFileTurn(m2), bashPrints(writeFileCommand(m2), m2), tokens.rotated);
    assert(turn.sessionId === sessionId, "The mutation opened a different session."); const stream = await streamText(sessionId, tokens.rotated);
    assert(stream.includes(m2), "The mutation turn never reached the session stream.");
  });

  await step("RESTORE", edenFix, async () => {
    const measured = await watching(() => eden("restore", ["--pair", pair])); const restored = measured.result;
    assert(restored.ok, `eden refused the restore (${restored.error?.code ?? "unknown"}): ${redact(restored.error?.message ?? "")}`);
    assert(restored.restore?.pair === pair, "The restore did not report the requested pair.");
    summary.restore = { offlineSeconds: Math.round(measured.state.longestMs / 100) / 10 };
    await health();
    // The restore is proven in both places, not reported: the conversation carries the first marker and NOT
    // the post-backup one, and the session file reads back the first marker through a fresh model turn.
    await proveState(sessionId, m1, { absentMarker: m2, token: tokens.rotated });
    await admit(tokens.rotated, 202);
  });

  await step("DESTROY_REFUSAL", "Destroy without consent must refuse; investigate if it did anything else.", async () => {
    const refused = await eden("destroy", []);
    assert(!refused.ok && refused.error?.code === "EVE_LS_DELETE_DATA_REQUIRED",
      `Destroy without --delete-data did not refuse with EVE_LS_DELETE_DATA_REQUIRED (${refused.error?.code ?? "no error"}).`);
    assert(typeof refused.error.remediation === "string" && refused.error.remediation.includes("--delete-data"),
      "The refusal does not name --delete-data in its remediation.");
  });

  await step("DESTROY", "Run the printed destroy retry command, then inspect the account in the Lightsail console.", async () => {
    const result = await eden("destroy", ["--delete-data"]);
    assert(result.ok && result.status === "destroyed", `Destroy did not report destroyed (${result.error?.code ?? result.status ?? "unknown"}).`);
    destroyDone = true; const again = await eden("destroy", ["--delete-data"]);
    assert(again.ok && again.status === "absent", "A repeated destroy did not report absent.");
  });

  summary.ok = true;
} catch (error) {
  summary.error ??= {
    code: "AWS_LIVE_INPUT",
    message: redact(error instanceof Error ? error.message : String(error)),
    remediation: "Check the harness scratch directory and the printed step, then rerun.",
  };
} finally {
  // Cleanup, whenever a deploy was started and however the run ended — failure, interrupt, anything: destroy
  // with the recorded state, then independent proof. Nothing is proved by the destroy's own report alone.
  const failures = []; let provenGone = false;
  // Cleanup carries its own twenty-minute budget, independent of the run's 90-minute ceiling: however late
  // the run failed, recovery gets its full window and no more.
  const cleanupEnd = Date.now() + 20 * 60_000;
  if (deployStarted && project !== undefined) {
    for (let attempt = 1; attempt <= 2 && !provenGone && Date.now() < cleanupEnd; attempt += 1) {
      try {
        const cleanup = await run(process.execPath, [
          cli, "destroy", "--target", "aws", "--project", project, "--env", "preview", "--name", name,
          "--region", region, "--profile", profile, "--json", "--delete-data",
        ], { cwd: project, env: cliEnv, timeout: 900_000 });
        if (cleanup.exit !== 0 && !destroyDone) failures.push(`destroy exit ${cleanup.exit}`);
        // Independent absence reads: the instance and the static IP must read as not-found, and the
        // account-wide inventory must hold no instance, static IP or snapshot beyond the baseline taken
        // before the first write. Anything new is named for the operator, never deleted by the harness.
        // The project folder is the way back to the server, so proof is strict: a destroy attempt must have
        // succeeded AND the instance and static IP must read as absent AND the inventory must hold nothing
        // beyond the baseline. Absence alone after a failed or cut-off destroy never deletes the folder.
        const destroySucceeded = cleanup.exit === 0 || destroyDone;
        if ((await readInstance().catch(() => "unreadable")) === undefined &&
            (await readStaticIp().catch(() => "unreadable")) === undefined) {
          const after = await inventory().catch(() => undefined);
          if (after !== undefined) {
            const fresh = [
              ...after.instances.filter((entry) => !baseline.instances.includes(entry)),
              ...after.ips.filter((entry) => !baseline.ips.includes(entry)),
              ...after.snapshots.filter((entry) => !baseline.snapshots.includes(entry)),
            ];
            if (fresh.length === 0 && destroySucceeded) provenGone = true;
            else if (fresh.length > 0) failures.push("new resources beyond the baseline: " + fresh.join(", "));
          } else failures.push("the inventory read failed");
        } else failures.push("the instance or the static IP still reads as present");
      } catch { failures.push("cleanup reads"); }
    }
  }
  // Interrupts are over: the summary and the exit code are decided now, never by a late signal.
  process.removeAllListeners("SIGINT"); process.removeAllListeners("SIGTERM"); let kept;
  if (deployStarted && !provenGone) {
    // The project folder is the only way back to the server: its .eden records are what destroy needs.
    kept = scratch;
  } else {
    try {
      if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
    } catch {
      failures.push("scratch directory"); kept = scratch;
    }
  }
  if (failures.length > 0 || (deployStarted && !provenGone)) {
    const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
    const retry = "eden destroy --target aws --project " + quote(project ?? "<kept project>") + " --env preview --name " + quote(name) +
      " --region " + quote(region) + " --profile " + quote(profile) + " --delete-data";
    summary.cleanup = {
      ok: false,
      code: "AWS_LIVE_CLEANUP",
      message: "The harness could not prove the server and its address are gone: " + [...new Set(failures)].join("; ") + ".",
      remediation: `Run the destroy retry command, then check the console: ${retry}. ` +
        `The resource names are ${instanceName} and ${staticIpName}.`,
      ...(kept === undefined ? {} : { project: join(kept, "project") }),
    };
    if (kept !== undefined) {
      console.error(`! cleanup unproven — the project folder is kept at ${join(kept, "project")}; the resource names are ${instanceName} and ${staticIpName}.`);
    }
  } else {
    summary.cleanup = { ok: true };
  }
  summary.ok = summary.ok === true && summary.cleanup.ok && !interrupted;
  if (interrupted && summary.error === undefined) {
    summary.error = { code: "AWS_LIVE_INTERRUPTED", message: "The run was interrupted.", remediation: "Rerun the harness; cleanup already ran." };
  }
  summary.minutes = Math.round((Date.now() - startTime) / 6_000) / 10; console.log(JSON.stringify(summary)); process.exitCode = summary.ok ? 0 : 1;
}

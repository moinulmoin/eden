/* global AbortSignal, Buffer, clearTimeout, console, fetch, process, setTimeout, URL */

// Live validation of the AWS target against real AWS: the whole target lifecycle through the public CLI —
// deploy, talk, update, secrets change, server reboot, backup, restore, destroy twice — after proving the
// premise the target's ownership model stands on: Lightsail refuses a second instance and a second static IP
// under the same name. Never committed results; the account number, addresses and keys stay out of the summary.
//
//   AWS_REGION=us-east-1 AWS_PROFILE=eden-test node validation/live-aws/run.mjs
//
// AWS_REGION is required. AWS_PROFILE names the validation account's profile; without it the SDK's default
// credential chain is used (environment keys or the default profile). The credentials need only the documented
// policy in docs/aws-policy/lightsail.json. A full run takes well under an hour; the server bills $12/month
// prorated and inbound transfer is free, so the run costs a few cents and never approaches the one-dollar
// ceiling the maintainer approved.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(repo, "packages", "cli", "dist", "index.js");

// The AWS SDK is the CLI's own dependency: the harness resolves the exact versions Eden ships with instead of
// pinning a second copy.
const require = createRequire(join(repo, "packages", "cli", "package.json"));
const {
  AllocateStaticIpCommand, CreateInstancesCommand, DeleteInstanceCommand, GetInstanceAccessDetailsCommand,
  GetInstanceCommand, GetStaticIpCommand, LightsailClient, PutInstancePublicPortsCommand, ReleaseStaticIpCommand,
} = require("@aws-sdk/client-lightsail");

const region = process.env.AWS_REGION?.trim();
assert(region && /^[a-z]{2}-[a-z]+-\d+$/u.test(region), "AWS_REGION is required (for example us-east-1).");
const profile = process.env.AWS_PROFILE?.trim() || undefined;

// The server shape comes from the shipped contract, so the harness tests what Eden creates rather than a copy
// of it. If these patterns stop matching, read the contract and update the harness deliberately.
const contract = readFileSync(join(repo, "packages", "cli", "src", "eve-lightsail-contract.ts"), "utf8");
const blueprintId = contract.match(/LS_BLUEPRINT_ID = "([^"]+)"/u)?.[1];
const bundleId = contract.match(/LS_BUNDLE_ID = "([^"]+)"/u)?.[1];
assert(blueprintId && bundleId, "Could not read the blueprint and bundle from eve-lightsail-contract.ts.");

const ls = new LightsailClient({ region });
const name = "edenlive" + randomBytes(4).toString("hex"); // 8 hex chars; instance name eden-<name>-preview stays short
const instanceName = `eden-${name}-preview`;
const staticIpName = `${instanceName}-ip`;
const authToken = randomBytes(24).toString("hex");
const authTokenRotated = randomBytes(24).toString("hex");
const secrets = [authToken, authTokenRotated];
const steps = [];
const summary = { ok: false, target: "aws", name, region, steps, cleanup: { ok: false } };

const startTime = Date.now();
let scratch, project, cliEnv, origin, interrupted = false, deployed = false, destroyed = false;
process.once("SIGINT", () => { interrupted = true; });
process.once("SIGTERM", () => { interrupted = true; });

function redact(message) {
  return secrets.reduce((text, value) => text.replaceAll(value, "[redacted]"), String(message));
}

async function step(id, remediation, operation) {
  const code = "AWS_LIVE_" + id;
  const start = Date.now();
  try {
    assert(!interrupted, "The run was interrupted.");
    const result = await operation();
    assert(!interrupted, "The run was interrupted.");
    steps.push({ step: id.toLowerCase(), ok: true, durationMs: Date.now() - start });
    console.error(`✓ ${id.toLowerCase()} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
    return result;
  } catch (error) {
    steps.push({ step: id.toLowerCase(), ok: false, code, durationMs: Date.now() - start });
    console.error(`✗ ${id.toLowerCase()} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
    summary.error = { code, message: redact(error instanceof Error ? error.message : String(error)), remediation };
    throw error;
  }
}

function run(file, args, { cwd, env, timeout = 1_200_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    const killer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", rejectPromise);
    child.on("close", (exit, signal) => {
      clearTimeout(killer);
      resolvePromise({ exit, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
    });
  });
}

// One eden command through the public CLI, asserting the one-JSON-object contract: exactly one object on
// stdout, ok in step with the exit code, secrets nowhere in the output.
async function eden(command, extra = [], { timeout = 2_400_000 } = {}) {
  const args = [
    cli, command, "--target", "aws", "--project", project, "--env", "preview", "--name", name,
    "--region", region, ...(profile === undefined ? [] : ["--profile", profile]), "--json", ...extra,
  ];
  const result = await run(process.execPath, args, { cwd: project, env: cliEnv, timeout });
  const output = result.stdout + result.stderr;
  for (const value of secrets) assert(!output.includes(value), "A runtime secret appeared in Eden's output.");
  assert(result.exit === 0 || result.exit === 1, `eden ${command} did not exit 0 or 1 (exit ${result.exit}, signal ${result.signal ?? "none"}).`);
  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    throw new Error(`eden ${command} stdout was not exactly one JSON object: ${redact(result.stdout.slice(0, 300))}`);
  }
  assert(json && typeof json === "object" && !Array.isArray(json), `eden ${command} did not emit a JSON object.`);
  assert(json.command === "eden " + command && json.target === "aws" && json.environment === "preview" &&
    json.name === name && Array.isArray(json.checks) && Array.isArray(json.warnings),
  `eden ${command} emitted an unexpected AWS result.`);
  assert(json.ok === (result.exit === 0), `eden ${command}'s JSON status disagreed with its exit code.`);
  return json;
}

async function health(url) {
  const response = await fetch(url + "/eve/v1/health", { redirect: "error", signal: AbortSignal.timeout(8_000) });
  const body = JSON.parse(await response.text());
  assert(response.ok && body?.ok === true && body.status === "ready", `Eve did not report ready health (HTTP ${response.status}).`);
}

async function admit(url, token, expected) {
  const response = await fetch(url + "/eve/v1/session", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    ...(token === undefined ? {} : { headers: { authorization: "Bearer " + token } }),
  });
  assert(response.status === expected, `Expected HTTP ${expected} from session admission, got ${response.status}.`);
  if (expected !== 202) return undefined;
  const { sessionId } = JSON.parse(await response.text());
  assert(typeof sessionId === "string" && /^wrun_[A-Z0-9]+$/iu.test(sessionId), "Session admission did not return a valid wrun_ id.");
  return sessionId;
}

// Poll health once a second while work runs and record the longest contiguous window it was unreachable:
// that window is the agent-offline duration users care about.
function watchOutage(url, stop) {
  const state = { longestMs: 0, samples: 0 };
  const loop = (async () => {
    let failingSince;
    while (!stop.done) {
      const now = Date.now();
      let up = false;
      try {
        const response = await fetch(url + "/eve/v1/health", { redirect: "error", signal: AbortSignal.timeout(5_000) });
        up = response.ok;
      } catch { up = false; }
      state.samples += 1;
      if (!up && failingSince === undefined) failingSince = now;
      if (up && failingSince !== undefined) {
        state.longestMs = Math.max(state.longestMs, now - failingSince);
        failingSince = undefined;
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
    }
    if (failingSince !== undefined) state.longestMs = Math.max(state.longestMs, Date.now() - failingSince);
  })();
  return { state, loop };
}

// A TCP probe of port 22: after every Eden command and after the harness's own reboot, the firewall must be
// closed again, so a connection either refuses or times out. Any successful connect is a failure.
async function port22Closed(ip) {
  const { connect } = await import("node:net");
  const open = await new Promise((resolvePromise) => {
    const socket = connect({ host: ip, port: 22, timeout: 6_000 });
    socket.once("connect", () => { socket.destroy(); resolvePromise(true); });
    socket.once("timeout", () => { socket.destroy(); resolvePromise(false); });
    socket.once("error", () => resolvePromise(false));
  });
  assert(!open, "Port 22 accepted a connection after the command ended; the firewall must be closed.");
}

function assertNotFound(error, what) {
  const text = `${error?.name ?? ""} ${error?.message ?? ""}`;
  assert(/not\s*found|does not exist|NotFoundException/iu.test(text), `${what} did not read as absent: ${text.slice(0, 160)}`);
}

try {
  await step("SETUP", "Run pnpm run build first; set AWS_REGION and sign in the validation profile.", async () => {
    assert(existsSync(cli), "Build the workspace with pnpm run build first.");
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "eden-live-aws-")));
    project = join(scratch, "project");
    mkdirSync(join(scratch, "home"));
    mkdirSync(join(scratch, "tmp"));
    cpSync(join(repo, "validation", "eve-compat", "latest"), project, {
      recursive: true,
      filter: (path) => !["node_modules", ".eden", ".eve"].includes(path.split("/").at(-1)),
    });
    // The child environment forwards exactly what the credential chain and the tools need. AWS_PROFILE is never
    // forwarded: Eden refuses an ambient profile by design, and the harness passes --profile explicitly instead.
    cliEnv = {
      PATH: process.env.PATH, HOME: join(scratch, "home"),
      TMPDIR: join(scratch, "tmp"), TMP: join(scratch, "tmp"), TEMP: join(scratch, "tmp"),
      EDEN_TELEMETRY: "off",
      AWS_REGION: region,
      ...(process.env.AWS_DEFAULT_REGION === undefined ? {} : { AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION }),
      ...(process.env.AWS_ACCESS_KEY_ID === undefined ? {} : { AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID }),
      ...(process.env.AWS_SECRET_ACCESS_KEY === undefined ? {} : { AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY }),
      ...(process.env.AWS_SESSION_TOKEN === undefined ? {} : { AWS_SESSION_TOKEN: process.env.AWS_SESSION_TOKEN }),
      ...(process.env.AWS_SHARED_CREDENTIALS_FILE === undefined ? {} : { AWS_SHARED_CREDENTIALS_FILE: process.env.AWS_SHARED_CREDENTIALS_FILE }),
      ...(process.env.AWS_CONFIG_FILE === undefined ? {} : { AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE }),
      ...(process.env.DOCKER_CONFIG === undefined ? {} : { DOCKER_CONFIG: process.env.DOCKER_CONFIG }),
    };
    assert(cliEnv.AWS_PROFILE === undefined && cliEnv.AWS_DEFAULT_PROFILE === undefined, "AWS_PROFILE must not reach Eden.");
    const ssh = await run("ssh", ["-V"], { env: cliEnv, timeout: 10_000 });
    assert(ssh.exit === 0, "A local ssh client is required.");
    const docker = await run("docker", ["version", "--format", "{{.Server.Version}}"], { env: cliEnv, timeout: 30_000 });
    assert(docker.exit === 0, "A running local Docker engine is required for the image build.");
    // STS verification of the harness's own credentials, through the same SDK; the account number is never printed.
    const { STSClient, GetCallerIdentityCommand } = require("@aws-sdk/client-sts");
    const sts = new STSClient({ region });
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    assert(/^\d{12}$/u.test(identity.Account ?? ""), "STS did not prove the harness credentials.");
  });

  await step("DUP_PROOF", "Inspect the probe resources edenlvdup* in the Lightsail console and delete them by hand.", async () => {
    // The premise the ownership model stands on: instance names and static IP names are unique per account and
    // region, so creation is the claim. Proven on real AWS before anything else, as the plan demands.
    const probe = "edenlvdup" + randomBytes(2).toString("hex");
    try {
      await ls.send(new CreateInstancesCommand({ instanceNames: [probe], blueprintId, bundleId }));
      await assert.rejects(
        ls.send(new CreateInstancesCommand({ instanceNames: [probe], blueprintId, bundleId })),
        (error) => /already exist|AlreadyExists|InvalidInputValue/iu.test(`${error?.name} ${error?.message}`),
        "Lightsail accepted a second instance under the same name.",
      );
    } finally {
      await ls.send(new DeleteInstanceCommand({ instanceName: probe, forceDeleteAddOns: true })).catch(() => undefined);
    }
    try {
      await ls.send(new AllocateStaticIpCommand({ staticIpName: probe }));
      await assert.rejects(
        ls.send(new AllocateStaticIpCommand({ staticIpName: probe })),
        (error) => /already exist|AlreadyExists|InvalidInputValue/iu.test(`${error?.name} ${error?.message}`),
        "Lightsail accepted a second static IP under the same name.",
      );
    } finally {
      await ls.send(new ReleaseStaticIpCommand({ staticIpName: probe })).catch(() => undefined);
    }
  });

  const envFile = join(scratch, "runtime.env");
  writeFileSync(envFile, "EVE_COMPAT_AUTH_TOKEN=" + authToken + "\n", { mode: 0o600 });
  const rotatedEnvFile = join(scratch, "runtime-rotated.env");
  writeFileSync(rotatedEnvFile, "EVE_COMPAT_AUTH_TOKEN=" + authTokenRotated + "\n", { mode: 0o600 });

  let first;
  await step("DEPLOY", "Read the eden error object, fix the cause its remediation names, and rerun the harness.", async () => {
    first = await eden("deploy", ["--env-file", envFile]);
    assert(first.ok, `eden refused the first deploy (${first.error?.code ?? "unknown"}): ${redact(first.error?.message ?? "")}`);
    assert(first.deployment?.status === "deployed", "The first deploy did not report deployed.");
    assert(/^https:\/\/\d{1,3}(?:\.\d{1,3}){3}\.sslip\.io$/u.test(first.deployment.origin ?? ""),
      `The default origin is not the sslip.io form: ${first.deployment?.origin ?? "absent"}.`);
    assert(typeof first.deployment.imageId === "string", "The deploy did not report an image id.");
    assert(first.checks.some((entry) => entry.id === "AWS-PRICE" && entry.status === "passed"),
      "The first deploy did not print the price before creating the server.");
    origin = first.deployment.origin;
    deployed = true;
  });

  await step("TALK", "Check the deployment's health and auth behavior by hand, then destroy with the printed command.", async () => {
    await health(origin);
    const unauthenticated = await fetch(origin + "/eve/v1/session", { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000) });
    assert(unauthenticated.status === 401, `Expected unauthenticated HTTP 401, got ${unauthenticated.status}.`);
    const sessionId = await admit(origin, authToken, 202);
    assert(sessionId !== undefined, "Session admission failed.");
    // Admission writes the workflow run through the Postgres World, so a 202 is the user-visible proof the
    // included database works end to end.
    await port22Closed(origin.split("//")[1].split(".")[0]);
  });

  let second;
  await step("UPDATE", "Read the eden error object, fix the cause its remediation names, and rerun the harness.", async () => {
    // Change the project so the update builds a genuinely new image.
    writeFileSync(join(project, "agent", "instructions.md"),
      readFileSync(join(project, "agent", "instructions.md"), "utf8") + "\nValidation update marker.\n");
    const stop = { done: false };
    const watcher = watchOutage(origin, stop);
    try {
      second = await eden("deploy", ["--env-file", envFile]);
    } finally {
      stop.done = true;
      await watcher.loop;
    }
    assert(second.ok, `eden refused the update (${second.error?.code ?? "unknown"}): ${redact(second.error?.message ?? "")}`);
    assert(second.deployment?.status === "updated", `The update reported ${second.deployment?.status ?? "nothing"} instead of updated.`);
    assert(second.deployment.origin === first.deployment.origin, "The update changed the origin.");
    assert(second.deployment.imageId !== first.deployment.imageId, "The update kept the same image id; the project change did not rebuild.");
    summary.update = { offlineMs: watcher.state.longestMs, samples: watcher.state.samples };
    await health(origin);
    await port22Closed(origin.split("//")[1].split(".")[0]);
  });

  await step("SECRETS", "Read the eden error object, fix the cause its remediation names, and rerun the harness.", async () => {
    const rotated = await eden("deploy", ["--env-file", rotatedEnvFile]);
    assert(rotated.ok, `eden refused the secrets-change deploy (${rotated.error?.code ?? "unknown"}).`);
    assert(rotated.deployment?.origin === origin, "The secrets-change deploy changed the origin.");
    await health(origin);
    await admit(origin, authToken, 401);
    const sessionId = await admit(origin, authTokenRotated, 202);
    assert(sessionId !== undefined, "Session admission with the rotated token failed.");
  });

  await step("REBOOT", "Open the Lightsail console, reboot the instance by hand, and check the firewall ports.", async () => {
    // The harness reboots the server with only the actions the documented deploy policy already grants: open
    // port 22 for its own address, fetch the short-lived credentials, sudo reboot, close the port again.
    const ip = origin.split("//")[1].split(".")[0];
    const callerReply = await fetch("https://checkip.amazonaws.com", { signal: AbortSignal.timeout(10_000) });
    const caller = (await callerReply.text()).trim();
    assert(/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(caller), `checkip.amazonaws.com did not return the caller's IPv4: ${caller.slice(0, 60)}`);
    const ports = (open22) => ({
      instanceName,
      portInfos: [
        { fromPort: 80, toPort: 80, protocol: "tcp" },
        { fromPort: 443, toPort: 443, protocol: "tcp" },
        ...(open22 ? [{ fromPort: 22, toPort: 22, protocol: "tcp", cidrs: [`${caller}/32`] }] : []),
      ],
    });
    const sessionDir = await mkdtemp(join(tmpdir(), "eden-live-aws-ssh-"));
    let rebootedAt;
    try {
      await ls.send(new PutInstancePublicPortsCommand(ports(true)));
      const reply = await ls.send(new GetInstanceAccessDetailsCommand({ instanceName }));
      const details = reply.accessDetails;
      assert(details?.username === "ubuntu" && typeof details.privateKey === "string" && typeof details.certKey === "string" &&
        Array.isArray(details.hostKeys) && details.hostKeys.length > 0, "AWS returned unusable SSH access details.");
      const keyFile = join(sessionDir, "key");
      await writeFile(keyFile, details.privateKey, { mode: 0o600 });
      await writeFile(keyFile + "-cert.pub", details.certKey, { mode: 0o600 });
      // The API's host public key is bare base64 without the algorithm prefix; rebuild the known_hosts line.
      const hostKeyLines = details.hostKeys.map((row) => `${ip} ${row.algorithm} ${row.publicKey}`);
      const knownHosts = join(sessionDir, "known_hosts");
      await writeFile(knownHosts, hostKeyLines.join("\n") + "\n", { mode: 0o600 });
      const argv = [
        "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHosts}`,
        "-o", "GlobalKnownHostsFile=/dev/null", "-o", "KnownHostsCommand=/bin/true",
        "-o", `IdentityFile=${keyFile}`, "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10",
        "-p", "22", `ubuntu@${ip}`, "sudo", "reboot",
      ];
      // sshd is already running on a booted server; only firewall propagation can lag, so retry briefly.
      const deadline = Date.now() + 90_000;
      for (;;) {
        const attempt = await run("ssh", argv, { env: cliEnv, timeout: 30_000 });
        // Once ssh reaches the shell, sudo reboot drops the connection: every exit shape after that point is the
        // reboot happening, not a failure. A refusal before authentication means the firewall is not open yet.
        const refused = /Connection timed out|Operation timed out|Connection refused|Permission denied|Host key verification failed/iu.test(attempt.stderr);
        if (!refused || attempt.exit === 0) {
          rebootedAt = Date.now();
          break;
        }
        assert(Date.now() < deadline, `ssh never reached the server: ${attempt.stderr.slice(0, 160)}`);
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 3_000));
      }
      assert(rebootedAt !== undefined, "The reboot command was never delivered.");
    } finally {
      await ls.send(new PutInstancePublicPortsCommand(ports(false))).catch(() => undefined);
      await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
    }
    // Measure the outage the reboot caused, then prove the server started its containers on its own.
    const deadline = Date.now() + 600_000;
    let recoveredAt;
    while (Date.now() < deadline) {
      try {
        await health(origin);
        recoveredAt = Date.now();
        break;
      } catch { /* still booting */ }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
    }
    assert(recoveredAt !== undefined, "The agent did not serve again within ten minutes of the reboot.");
    summary.reboot = { offlineMs: recoveredAt - rebootedAt };
    const instance = await ls.send(new GetInstanceCommand({ instanceName }));
    assert(instance.instance?.state?.name === "running", "The instance is not running after the reboot.");
    await admit(origin, authTokenRotated, 202);
    await port22Closed(ip);
  });

  let pair;
  await step("BACKUP", "Read the eden error object, fix the cause its remediation names, and rerun the harness.", async () => {
    const backup = await eden("backup", []);
    assert(backup.ok, `eden refused the backup (${backup.error?.code ?? "unknown"}): ${redact(backup.error?.message ?? "")}`);
    assert(typeof backup.backup?.pair === "string" && backup.backup.pair.length > 0, "The backup did not report its pair.");
    assert(Array.isArray(backup.backup.pairs) && backup.backup.pairs.includes(backup.backup.pair),
      "The backup pair is not in the retained list.");
    pair = backup.backup.pair;
  });

  await step("RESTORE", "Read the eden error object, fix the cause its remediation names, and rerun the harness.", async () => {
    const restored = await eden("restore", ["--pair", pair]);
    assert(restored.ok, `eden refused the restore (${restored.error?.code ?? "unknown"}): ${redact(restored.error?.message ?? "")}`);
    assert(restored.restore?.pair === pair, "The restore did not report the requested pair.");
    await health(origin);
    await admit(origin, authTokenRotated, 202);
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
    destroyed = true;
    const again = await eden("destroy", ["--delete-data"]);
    assert(again.ok && again.status === "absent", "A repeated destroy did not report absent.");
  });

  await step("ABSENCE", "Inspect the Lightsail console for the instance and static IP names and delete them by hand.", async () => {
    await assert.rejects(ls.send(new GetInstanceCommand({ instanceName })),
      (error) => { assertNotFound(error, "instance"); return true; },
      "The instance still exists after destroy.");
    await assert.rejects(ls.send(new GetStaticIpCommand({ staticIpName })),
      (error) => { assertNotFound(error, "static IP"); return true; },
      "The static IP still exists after destroy.");
  });

  summary.ok = true;
} catch (error) {
  summary.error ??= {
    code: "AWS_LIVE_INPUT",
    message: redact(error instanceof Error ? error.message : String(error)),
    remediation: "Check the harness scratch directory and the printed step, then rerun.",
  };
} finally {
  const failures = [];
  if (deployed && !destroyed) {
    try {
      const args = [
        cli, "destroy", "--target", "aws", "--project", project, "--env", "preview", "--name", name,
        "--region", region, ...(profile === undefined ? [] : ["--profile", profile]), "--json", "--delete-data",
      ];
      const cleanup = await run(process.execPath, args, { cwd: project, env: cliEnv, timeout: 900_000 });
      if (cleanup.exit !== 0) failures.push("destroy");
    } catch { failures.push("destroy"); }
  }
  let retainedScratch;
  if (failures.length > 0 || (deployed && !destroyed)) {
    retainedScratch = scratch;
  } else {
    try { if (scratch) rmSync(scratch, { recursive: true, force: true }); } catch {
      failures.push("scratch directory");
      retainedScratch = scratch;
    }
  }
  summary.cleanup = failures.length === 0 ? { ok: true } : {
    ok: false,
    code: "AWS_LIVE_CLEANUP",
    message: "The harness could not finish cleanup: " + failures.join(", ") + ".",
    remediation: "Run the destroy retry command, then delete nothing else by hand: eden destroy --target aws " +
      `--project <kept project> --env preview --name ${name} --region ${region}` +
      (profile === undefined ? "" : ` --profile ${profile}`) + " --delete-data",
    ...(retainedScratch === undefined ? {} : { scratch: retainedScratch }),
  };
  summary.ok &&= summary.cleanup.ok;
  summary.runtimeMinutes = Math.round((Date.now() - startTime) / 60_000);
  console.log(JSON.stringify(summary));
  process.exitCode = summary.ok ? 0 : 1;
}

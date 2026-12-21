import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, extname, join, resolve } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { promisify } from "node:util";
import { engine } from "../live-docker/engine.mjs";
import { assertCleanImage, assertCleanRecords, assertNoSecrets, watchDockerArgv } from "../live-docker/secrets.mjs";
import { createAws, entrypoint, expiryKey, harnessTags, managerKey, managerValue, pinScope, readConfig, runKey } from "./aws.mjs";
import {
  assertLookalikes, createLookalike, fixtureCa, readDatabase, removeDatabase, removeLookalike,
  startDatabase, writeRuntimeFiles,
} from "./fixture.mjs";
import {
  capture, definition, localImage, manifestDigest, proveDestroyed, pullPushedImage, restart, restartWindow, taskInventory,
  withSecondary,
} from "./native.mjs";
import * as probes from "./probes.mjs";
import { deleteOrphan, deleteRunStack, logArn, readFileSystem, readLogGroup, sweep } from "./sweep.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const internal = join(root, "packages", "cli", "dist", "eve-aws-cli.js");
const invocation = promisify(execFile);
const environment = "preview";
const awsRecords = join(".eden", "eve-deploy", "providers", "aws");
const blockedNodeEnv = new Set(["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_OPTIONS"]);
// Eden's serving task size; the trial measures it, it does not choose it.
const SERVING_MEMORY_MIB = 1024;
const { measure, scanLogs } = probes;
const instructions = {
  CONFIG: "Pass --live and --config with the approved sandbox profiles, VPC, subnets and certificate.",
  SCOPE: "Select distinct fixture and deploy principals in the approved sandbox account and region.",
  SETUP: "Use a private scratch directory and a region represented in the bundled RDS roots.",
  START_SWEEP: "Run sweep.mjs with --config in dry-run mode and inspect the reported identities.",
  FIXTURE: "Check the fixture role, DB class availability and the exact fixture stack before retrying.",
  DOCKER: "Select a local Docker context with no ambient endpoint overrides.",
  PREFLIGHT_SCOPE: "Check the AWS preflight scope refusal against the internal CLI contract.",
  PREFLIGHT_DB: "Check the AWS preflight refusal for a missing direct Postgres URL.",
  PREFLIGHT_ABSENCE: "Inspect the exact stack, EFS and log groups after both preflight refusals.",
  DEPLOY: "Build Eden with the internal AWS provider and inspect its stable deploy result before retrying.",
  HEALTH: "Check the exact serving task, target group and ACM hostname via the ALB address.",
  SESSION: "Check unauthenticated and bearer-authenticated session admission at the ALB.",
  PERSISTENCE: "Check the fixture's TLS connection and the exact admitted run in Postgres.",
  SSE: "Check that the ALB forwards paced SSE frames from one connection for more than 30 seconds.",
  SENTINEL: "Check that the serving task can write only the fixture sentinel in the EFS session mount.",
  UPDATE: "Inspect the replacement's digest, task, stack, origin and retained EFS before retrying.",
  UPDATE_PERSISTENCE: "Check the sentinel and the admitted run through the replacement task.",
  MEMORY: "Inspect the exact task exits, boot timings and one-second Eve/EFS samples before choosing a size.",
  RESTART: "Check the exact stopped task and the healthy same-revision replacement before proceeding.",
  SECRETS: "Check ECS environment and secret names, the image config and fixture logs without printing runtime values.",
  DESTROY: "Reconcile the exact AWS provider state and retry destroy without the env file.",
  DESTROY_REPEAT: "Check the target state's retained entries and fresh native proof, then retry destroy.",
  ABSENCE: "Inspect native identities, task exits and the two expected retained resources.",
  FOREIGN_SURVIVAL: "Inspect the original look-alike log groups and private fixture DB by exact identity.",
  CLEANUP: "Inspect the remaining fixture or provider resources. Remove only resources you can prove belong to this run.",
  RECOVER: "Pass --live --recover with the cleanup.recovery directory a run reported, and keep that directory until destroy answers.",
};

function problem(id, detail) {
  return {
    code: "AWS_LIVE_" + id, message: `The ${id.toLowerCase().replaceAll("_", " ")} step did not complete with proof.`,
    remediation: instructions[id], ...detail,
  };
}

export async function launchProvider({ args, options, project, env }, entry = internal) {
  if (!existsSync(entry)) return { unavailable: true };
  const source = `import { runEveAwsCli } from ${JSON.stringify(pathToFileURL(entry).href)};
process.exitCode = await runEveAwsCli(process.argv.slice(2), JSON.parse(process.argv[1]));`;
  const argv = ["--input-type=module", "-e", source, "--", JSON.stringify(options), ...args];
  try {
    const output = await invocation(process.execPath, argv, { cwd: project, env, timeout: 45 * 60_000, maxBuffer: 4 * 1024 * 1024 });
    return { ...output, exit: 0 };
  } catch (error) {
    return { stdout: error.stdout ?? "", stderr: error.stderr ?? "", exit: typeof error.code === "number" ? error.code : null };
  }
}

async function prepare(scratch, region) {
  const project = join(scratch, "project");
  await cp(join(root, "validation", "eve-compat", "latest"), project, {
    recursive: true, filter: (path) => !["node_modules", ".eden", ".eve", ".output", ".env"].includes(path.split("/").at(-1)),
  });
  await cp(new URL("./fixture/agent/", import.meta.url), join(project, "agent"), { recursive: true });
  await writeFile(join(project, "rds-roots.crt"), await fixtureCa(region), { flag: "wx", mode: 0o644 });
  return project;
}

async function localCli(scratch, needles) {
  assert(!process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT);
  const env = {
    PATH: process.env.PATH, HOME: homedir(), TMPDIR: scratch, TMP: scratch, TEMP: scratch,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"), EDEN_TELEMETRY: "off",
  };
  const docker = engine(env);
  const bin = join(scratch, "bin");
  const contexts = JSON.parse(await docker.docker(["context", "inspect"]));
  const endpoint = contexts[0]?.Endpoints?.docker?.Host;
  assert(contexts.length === 1 && typeof endpoint === "string" && /^unix:\/\//u.test(endpoint));
  await mkdir(bin, { mode: 0o700 });
  const watch = watchDockerArgv(bin, docker.executable, needles, env.DOCKER_CONFIG);
  return {
    env: { ...env, PATH: bin + delimiter + env.PATH }, docker, watch, endpoint,
    free: async (dir) => { const disk = await statfs(dir); return disk.bavail * disk.bsize; },
    scanImage: (id) => assertCleanImage(docker, id, watch.needles, env),
  };
}

// Keeps the provider state where Eden wrote it: the target file and operation lock under .eden/eve-deploy. The project
// id hashes the project path, and destroy needs the run's harness tags, so a copy elsewhere could not replay destroy.
// recovery.json holds the exact destroy arguments and options `--recover` replays. The rest of scratch goes (the
// harness's own secret files already left in teardown). Nothing in the project is ever deleted here: the state is kept
// before any check, so a canary found later (`checkRecovery`) is reported, never a reason to drop it.
async function keepRecovery(scratch, project, config, args, options, needles) {
  const records = join(project, awsRecords);
  if (!existsSync(records)) return;
  assert((await lstat(records)).isDirectory() && await realpath(records) === join(await realpath(project), awsRecords));
  assert(resolve(project, "..") === scratch && resolve(config, "..") === scratch);
  const kept = new Set([basename(project), basename(config)]);
  const left = [];
  for (const entry of await readdir(scratch)) {
    if (!kept.has(entry)) await rm(join(scratch, entry), { recursive: true, force: true }).catch(() => left.push(entry));
  }
  assert(left.length === 0, `scratch entries could not be removed: ${left.join(", ")}`);
  const recovery = { project, args, options };
  const text = JSON.stringify(recovery, null, 2) + "\n";
  assertNoSecrets(text, needles, "AWS recovery arguments");
  await writeFile(join(scratch, "recovery.json"), text, { mode: 0o600, flag: "wx" });
  return { directory: scratch, ...recovery };
}

// Scans what recovery kept: the provider state under .eden and the config first, on their own, then the disposable build
// material (the build trees inside .eden and the project sources). Each is its own cleanup, and neither deletes anything.
async function checkRecovery({ directory, project }, needles, cleanup) {
  // The walk itself can fail on an unreadable entry; it stays inside the cleanup so the run still reports what it kept.
  let eden = [];
  await cleanup("provider-state", async () => {
    eden = await recoveryFiles(join(project, ".eden"));
    await scanFiles(eden.filter(({ disposable }) => !disposable), needles);
    assertNoSecrets(await readFile(join(directory, "aws.json"), "utf8"), needles, "AWS recovery config");
  });
  await cleanup("provider-build-scratch", async () => {
    const sources = [];
    for (const entry of await readdir(project)) {
      if (entry !== ".eden") sources.push(...await recoveryFiles(join(project, entry), true));
    }
    await scanFiles([...eden.filter(({ disposable }) => disposable), ...sources], needles);
  });
}

async function recoveryFiles(path, disposable = false) {
  const stat = await lstat(path);
  if (!stat.isDirectory()) return [{ path, stat, disposable }];
  const found = [];
  for (const entry of await readdir(path)) {
    found.push(...await recoveryFiles(join(path, entry), disposable || skipDirectories.has(entry)));
  }
  return found;
}

async function scanFiles(files, needles) {
  for (const { path, stat } of files) {
    assertNoSecrets(path, needles, "AWS recovery paths");
    if (stat.isSymbolicLink()) assertNoSecrets(await readlink(path), needles, "AWS recovery links");
    else if (stat.isFile()) assertNoSecrets(await readFile(path), needles, "AWS recovery records");
  }
}

const recoveryEnv = () => ({
  PATH: process.env.PATH, HOME: homedir(), TMPDIR: tmpdir(), DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"),
  EDEN_TELEMETRY: "off",
});

// Replays the provider's destroy from the kept project, with the run's exact arguments and harness tags.
export async function recoverDestroy(directory, entry = internal) {
  const { project, args, options } = JSON.parse(await readFile(join(directory, "recovery.json"), "utf8"));
  assert(resolve(project, "..") === resolve(directory) && existsSync(join(project, awsRecords)) && args[0] === "destroy" &&
    args[args.indexOf("--project") + 1] === project && !args.includes("--env-file") && options?.harnessTags);
  return launchProvider({ args, options, project, env: recoveryEnv() }, entry);
}

const redacted = "<redacted>";
const skipExtensions = new Set([".tar", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".zip", ".gz", ".tgz", ".node"]);
const skipDirectories = new Set(["container", "node_modules", ".output"]);

export function redact(text, needles) {
  let out = text;
  for (const needle of [...needles].sort((a, b) => b.length - a.length)) out = out.split(needle).join(redacted);
  return out;
}

async function copyRedacted(from, to, needles) {
  const stat = await lstat(from);
  if (stat.isDirectory()) {
    if (skipDirectories.has(basename(from))) return;
    await mkdir(to, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(from)) await copyRedacted(join(from, entry), join(to, redact(entry, needles)), needles);
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (skipExtensions.has(extname(from).toLowerCase()) || stat.size > 8 * 1024 * 1024) return;
  const original = await readFile(from);
  await writeFile(to, redact(original.toString("utf8"), needles), { mode: 0o600 });
}

// Keeps what explains a failed provider call: Eden's parsed JSON result, its stdout and stderr, and the project
// work folder including the target state under .eden/eve-deploy, without the container build tree. Every
// needle (runtime auth, database URL and password) is replaced in every copied text file, so the evidence
// survives a secret where assertCleanRecords would refuse it; the copy is then read back to prove it.
async function preserveEvidence(runId, command, result, output, project, needles) {
  const evidence = await mkdtemp(join(tmpdir(), `eden-live-aws-evidence-${runId.slice(0, 8)}-`));
  try {
    await writeFile(join(evidence, `eden-${command}.json`), redact(JSON.stringify(result ?? { unparsed: true }, null, 2), needles) + "\n", { mode: 0o600 });
    await writeFile(join(evidence, `eden-${command}.stderr.log`), redact(output.stderr ?? "", needles), { mode: 0o600 });
    await writeFile(join(evidence, `eden-${command}.stdout.log`), redact(output.stdout ?? "", needles), { mode: 0o600 });
    await copyRedacted(project, join(evidence, "project"), needles);
    await assertCleanRecords(evidence, [...needles]);
    return evidence;
  } catch (error) {
    await rm(evidence, { recursive: true, force: true });
    throw error;
  }
}

function providerCode(result) {
  const code = result?.error?.code;
  return typeof code === "string" && /^[A-Z][A-Z_0-9]{2,79}$/u.test(code) ? code : "UNRECOGNIZED_RESULT";
}

function expectedRefusal(result, check, code) {
  assert(result.ok === false && result.candidate === null && !result.deployment &&
    result.checks.some((item) => item.id === check && item.status === "failed") &&
    (providerCode(result) === code || result.error?.diagnostics?.some((item) => item.code === code)) &&
    typeof result.error?.remediation === "string" && result.error.remediation.length > 0);
}

function assertDeployment(result, scope) {
  const d = result.deployment;
  assert(d?.status === "deployed" && d.origin === "https://" + scope.hostname && manifestDigest.test(d.imageDigest) &&
    typeof d.stackId === "string" && d.stackId && typeof d.taskArn === "string" && d.taskArn &&
    typeof d.taskDefinitionArn === "string" && d.taskDefinitionArn &&
    ["verified", "pending"].includes(d.dns?.status) && d.dns.record?.name === scope.hostname &&
    d.dns.record.type === "CNAME" && typeof d.dns.record.value === "string" &&
    /^[a-zA-Z0-9.-]+\.elb\.amazonaws\.com$/u.test(d.dns.record.value) &&
    (d.dns.status === "verified" || result.warnings.some((warning) => warning.id === "EVE_AWS_DNS_PENDING")) &&
    typeof result.candidate?.generationId === "string" && typeof result.candidate?.sourceDigest === "string" &&
    typeof result.candidate?.outputDigest === "string" && Array.isArray(result.retained));
  return d;
}

function assertRetention(result, inventory) {
  const { efs, log } = inventory;
  assert(Array.isArray(result.retained) && result.retained.every(({ id, reason }) =>
    typeof id === "string" && id && typeof reason === "string" && reason) &&
    result.retained.some(({ id }) => id === efs.id) &&
    result.retained.some(({ id }) => id === log.id || id === log.name));
}

function memoryTaskOk(task) {
  return task && !task.containers?.some(({ exitCode, reason }) => exitCode === 137 || /outofmemory|oomkilled/iu.test(reason ?? "")) &&
    !/outofmemory|oomkilled/iu.test(task.stoppedReason ?? "");
}

function assertSafeNodeEnvironment(containers) {
  for (const { environment = [], environmentFiles = [], secrets = [] } of containers) {
    assert(Array.isArray(environmentFiles) && environmentFiles.length === 0 &&
      Array.isArray(environment) && Array.isArray(secrets) &&
      [...environment, ...secrets].every(({ name }) => typeof name === "string" && !blockedNodeEnv.has(name)));
  }
}

async function observeStop(aws, context, signal) {
  const cluster = context.out.ClusterArn;
  const arn = context.active.taskArn;
  while (!signal.aborted) {
    const result = await aws.call("ecs", "describeTasks", { cluster, tasks: [arn] });
    assert(result.tasks?.length === 1 && result.tasks[0].taskArn === arn && result.tasks[0].clusterArn === cluster &&
      result.failures?.length === 0);
    if (result.tasks[0].lastStatus === "STOPPED") return result.tasks[0];
    await delay(750, undefined, { signal });
  }
  return null;
}

export async function runHarness(scope, {
  aws, deployAws, launch = launchProvider, setupCli = localCli, app = probes, interrupted = () => false, absenceTimeout,
}) {
  const runId = randomUUID();
  const name = "eden-aws-live-" + runId.replaceAll("-", "").slice(0, 16);
  const expiresAt = new Date(Date.now() + 6 * 60 * 60_000).toISOString();
  const tags = harnessTags(runId, expiresAt);
  const auth = randomBytes(24).toString("hex");
  const sentinel = randomBytes(16).toString("hex");
  const needles = [auth];
  const steps = [];
  const tracks = { lookalikes: [] };
  const contexts = [];
  const observed = new Map();
  const summary = { ok: false, target: "aws", fixture: "latest", runId, steps, trials: [], deployments: [] };
  let scratch, project, cfg, cli, runtime, providerTouched, providerDestroyed, destroyStarted, startSwept, safeRetentions, noContextRetained, revision;
  let providerFailure, sentinelWritten, providerAmbiguous;

  // The harness's own evidence folder, listed next to the provider evidence once it holds something: the redacted cause of a
  // failed step (the secrets step of run 76f698ff lost it) and the events of a log group before a sweep deletes it.
  const harnessEvidence = join(tmpdir(), `eden-live-aws-evidence-${runId.slice(0, 8)}-harness`);
  const keptHarnessEvidence = () => {
    const evidence = (summary.evidence ??= []);
    if (!evidence.some((item) => item.command === "harness")) evidence.push({ command: "harness", path: harnessEvidence });
  };
  // A needle inside a serialized string survives in its JSON-escaped form, so that form is redacted too.
  const escapedNeedles = () => [...new Set(needles.flatMap((needle) => [needle, JSON.stringify(needle).slice(1, -1)]))]
    .sort((a, b) => b.length - a.length);
  const evidenceOptions = () => ({ exportTo: harnessEvidence, redact: (text) => redact(text, escapedNeedles()), exported: keptHarnessEvidence, runId });
  // A failed step or cleanup keeps the redacted cause of its error, so the next failure names its assertion; the cause
  // of a cleanup is kept like the cause of a step, under its cleanup name.
  async function rememberCause(kind, name, cause) {
    const text = redact(`${cause?.name ?? "Error"}: ${cause?.message ?? String(cause)}`, needles);
    try {
      await mkdir(harnessEvidence, { recursive: true, mode: 0o700 });
      await appendFile(join(harnessEvidence, "step-causes.log"),
        `${new Date().toISOString()} ${kind === "Step" ? "" : kind.toUpperCase() + " "}${name} ${text}\n`, { mode: 0o600 });
      await assertCleanRecords(harnessEvidence, [...needles]);
      keptHarnessEvidence();
    } catch (error) {
      process.stderr.write(redact(`${kind} ${name} failed; its cause could not be kept: ${error.message}\n`, needles));
    }
    process.stderr.write(`${kind} ${name} failed: ${text}\n`);
  }
  const rememberStepCause = (id, cause) => rememberCause("Step", id, cause);
  const rememberCleanupCause = (name, cause) => rememberCause("Cleanup", name, cause);

  async function step(id, operation) {
    const started = Date.now();
    providerFailure = undefined;
    try {
      assert(!interrupted());
      const result = await operation();
      assert(!interrupted());
      steps.push({ step: id.toLowerCase(), ok: true, durationMs: Date.now() - started });
      return result;
    } catch (cause) {
      const error = problem(id, providerFailure ? { providerCode: providerFailure } : undefined);
      steps.push({ step: id.toLowerCase(), ok: false, code: error.code, durationMs: Date.now() - started });
      summary.error = error;
      await rememberStepCause(id, cause);
      throw cause;
    }
  }

  const edenArgs = (command, config, envFile) => [command, "--target", "aws", "--aws-config", config, "--project", project,
    "--env", environment, "--name", name, "--json", ...(envFile ? ["--env-file", envFile] : [])];
  const edenOptions = () => ({ harnessTags: { runId, expiresAt } });

  async function eden(command, config, envFile) {
    const args = edenArgs(command, config, envFile);
    const options = edenOptions();
    assertNoSecrets(JSON.stringify([args, options]), needles, "Eden argv");
    const alreadyTouched = providerTouched;
    if (command === "deploy") providerTouched = providerAmbiguous = true;
    const output = await launch({ command, args, options, project, env: cli.env });
    if (output.unavailable) {
      providerTouched = alreadyTouched;
      providerAmbiguous = false;
      providerFailure = "INTERNAL_PROVIDER_NOT_BUILT";
      throw new Error("Missing internal AWS provider entry.");
    }
    // Evidence first: a failed command whose output carries a secret is exactly the run to explain, so the
    // redacted copy and the provider code are kept before the secret and shape checks refuse the output.
    const stdout = typeof output.stdout === "string" ? output.stdout : "";
    const stderr = typeof output.stderr === "string" ? output.stderr : "";
    const parsed = (() => { try { return JSON.parse(stdout); } catch { return undefined; } })();
    if (parsed?.ok === false) providerFailure = providerCode(parsed);
    if (command !== "preflight" && output.exit !== 0) {
      const evidence = await preserveEvidence(runId, command, parsed, { stdout, stderr }, project, needles).catch((error) => {
        process.stderr.write(redact(`Eden ${command} failed (${providerFailure ?? "UNREADABLE_RESULT"}); evidence could not be kept: ${error.message}\n`, needles));
        return undefined;
      });
      if (evidence !== undefined) {
        (summary.evidence ??= []).push({ command, path: evidence });
        process.stderr.write(redact(`Eden ${command} failed (${providerFailure ?? "UNREADABLE_RESULT"}); evidence kept at ${evidence}\n`, needles));
      }
    }
    assertNoSecrets(stdout + stderr, needles, "Eden invocation output");
    if (cli.watch) assert(!existsSync(cli.watch.leak));
    assert(parsed?.command === "eden " + command && parsed.target === "aws" && parsed.environment === environment &&
      parsed.name === name && typeof parsed.ok === "boolean" && Array.isArray(parsed.checks) && Array.isArray(parsed.warnings) &&
      output.exit === (parsed.ok ? 0 : 1));
    if (command === "deploy") providerAmbiguous = parsed.ok === false &&
      ["DEPLOY_INDETERMINATE", "CLEANUP_UNVERIFIED", "EVE_AWS_OWNERSHIP_UNPROVEN", "EVE_DEPLOY_BUSY", "UNRECOGNIZED_RESULT"]
        .some((code) => code === providerFailure || parsed.error?.diagnostics?.some((item) => item.code === code));
    return parsed;
  }

  async function setRevision(next) {
    const channel = join(project, "agent", "channels", "aws-live.ts");
    const file = await readFile(channel, "utf8");
    assert(file.includes(JSON.stringify(revision)));
    await writeFile(channel, file.replace(JSON.stringify(revision), JSON.stringify(next)));
    revision = next;
  }

  async function deploy() {
    const result = await eden("deploy", cfg, runtime.env);
    if (!result.ok && (providerFailure === "EVE_HEALTH_FAILED" || providerFailure === "EVE_DEPLOYMENT_FAILED" &&
      result.error?.diagnostics?.some(({ code }) => code === "EVE_HEALTH_FAILED"))) providerFailure = "EVE_HEALTH_FAILED";
    assert(result.ok);
    const d = assertDeployment(result, scope);
    const previous = contexts.at(-1);
    const current = await capture(aws, scope, d, tags, name);
    contexts.push(current);
    if (previous) {
      assert(d.stackId === previous.d.stackId && d.origin === previous.d.origin && d.taskArn !== previous.d.taskArn &&
        d.imageDigest !== previous.d.imageDigest && d.taskDefinitionArn !== previous.d.taskDefinitionArn &&
        current.efs.id === previous.efs.id && current.efs.birth === previous.efs.birth &&
        current.log.id === previous.log.id && current.log.birth === previous.log.birth);
    }
    summary.deployments.push({
      stackId: d.stackId, origin: d.origin, imageDigest: d.imageDigest, taskArn: d.taskArn, taskDefinitionArn: d.taskDefinitionArn,
    });
    return current;
  }

  async function rememberTasks(context) {
    const tasks = await taskInventory(aws, scope, context);
    for (const task of tasks) observed.set(task.taskArn, task);
    return tasks;
  }

  async function secrets(context, memoryMiB) {
    const observedTasks = await rememberTasks(context);
    const definitions = new Set([...observedTasks.map((task) => task.taskDefinitionArn),
      context.out.ServiceTaskDefinitionArn, context.out.MigrationTaskDefinitionArn]);
    for (const id of definitions) {
      const td = await definition(aws, scope, id);
      assertSafeNodeEnvironment(td.containerDefinitions);
      if (id === context.out.ServiceTaskDefinitionArn) {
        const volume = td.volumes?.[0];
        const container = td.containerDefinitions.find(({ name }) => name === "eve");
        const mount = container?.mountPoints;
        const secretPrefix = context.out.RuntimeSecretArn + ":";
        assert(["WORKFLOW_POSTGRES_URL", "EVE_COMPAT_AUTH_TOKEN"].every((key) => container?.secrets?.some(({ name, valueFrom }) =>
          name === key && valueFrom?.startsWith(secretPrefix + key + "::") && valueFrom.length > secretPrefix.length + key.length + 2)));
        assert(Number(td.cpu) === 256 && Number(td.memory) === memoryMiB && td.volumes?.length === 1 &&
          volume?.efsVolumeConfiguration?.fileSystemId === context.efs.id &&
          volume.efsVolumeConfiguration.authorizationConfig?.accessPointId === context.out.AccessPointId &&
          volume.efsVolumeConfiguration.authorizationConfig?.iam === "ENABLED" &&
          volume.efsVolumeConfiguration.transitEncryption === "ENABLED" &&
          mount?.length === 1 && mount[0].sourceVolume === volume.name &&
          mount[0].containerPath === "/workspace/.eve/sandbox-cache/just-bash/sessions");
      }
      assertNoSecrets(JSON.stringify(td), needles, "ECS task definitions and argv");
    }
    for (const task of observedTasks) assertSafeNodeEnvironment(task.overrides?.containerOverrides ?? []);
    assertNoSecrets(JSON.stringify(observedTasks), needles, "ECS task overrides");
    assertNoSecrets(JSON.stringify([context.stack.row, context.members, context.efs.tags, context.log.tags]), needles, "AWS resource records");
    assert(existsSync(cli.watch.seen) && !existsSync(cli.watch.leak));
    await assertCleanRecords(join(project, awsRecords), needles);
    const imageId = await localImage(aws, context);
    const pulled = await pullPushedImage(aws, scope, cli, scratch, context, imageId);
    let refused;
    try {
      const image = await cli.docker.inspect("image", imageId);
      assert(image?.Id === imageId && image.RepoDigests?.includes(pulled.reference) && Array.isArray(image.Config?.Env) &&
        image.Config.Env.every((entry) => typeof entry === "string" && !blockedNodeEnv.has(entry.split("=", 1)[0])));
      await cli.scanImage(imageId);
    } catch (cause) {
      refused = cause;
    }
    try {
      await pulled.remove();
    } catch (cause) {
      refused = refused === undefined ? cause : withSecondary(refused, cause);
    }
    if (refused) throw refused;
    await scanLogs(aws, context.log, needles);
  }

  // One trial at Eden's serving size: two starts, each measured against the memory and boot gates.
  async function trial() {
    const started = Date.now();
    const memoryMiB = SERVING_MEMORY_MIB;
    const first = await step("DEPLOY", () => deploy());
    const ready1 = await step("HEALTH", () => app.health(first.d, needles));
    await step("SECRETS", () => secrets(first, memoryMiB));
    const session = await step("SESSION", () => app.admit(first.d, auth, needles));
    await step("PERSISTENCE", () => app.assertPersisted(first.d, session, auth, needles));
    const stream = await step("SSE", () => app.pacedStream(first.d, auth, needles));
    await step("SENTINEL", async () => {
      if (sentinelWritten) await app.checkSentinel(first.d, auth, sentinel, revision, needles);
      else {
        await app.writeSentinel(first.d, auth, sentinel, needles);
        sentinelWritten = true;
      }
    });
    const m1 = await step("MEMORY", () => measure(aws, first, ready1, memoryMiB, needles));
    // The trial is recorded with its first measurement before the update, so a failed update keeps that result.
    const trial = { memoryMiB, stream, starts: [m1], ok: false };
    summary.trials.push(trial);
    const second = await step("UPDATE", async () => {
      await setRevision("eden-aws-live-replacement");
      return deploy();
    });
    const ready2 = await step("HEALTH", () => app.health(second.d, needles));
    await step("SECRETS", () => secrets(second, memoryMiB));
    await step("UPDATE_PERSISTENCE", async () => {
      await app.checkSentinel(second.d, auth, sentinel, revision, needles);
      await app.assertPersisted(second.d, session, auth, needles);
    });
    const m2 = await step("MEMORY", () => measure(aws, second, ready2, memoryMiB, needles));
    trial.starts.push(m2);
    const ok = await step("MEMORY", async () => {
      const tasks = await rememberTasks(second);
      const prior = observed.get(first.active.taskArn);
      const expected = new Set(contexts.map(({ active }) => active.taskArn));
      return m1.ok && m2.ok && prior?.lastStatus === "STOPPED" &&
        tasks.filter((task) => (task.createdAt?.getTime() ?? Infinity) >= started).every((task) => memoryTaskOk(task) &&
          (task.group?.startsWith("service:") ? expected.has(task.taskArn) :
            task.lastStatus === "STOPPED" && task.containers?.length > 0 && task.containers.every(({ exitCode }) => exitCode === 0)));
    });
    trial.ok = ok;
    return { ok, current: second };
  }

  // Every destroy result Eden answers with is kept: the rerun must answer `absent` for the same retained items.
  function rememberDestroy(command, result) {
    (summary.destroyResults ??= []).push({
      command, status: result.status ?? null, ok: result.ok,
      retained: Array.isArray(result.retained) ? result.retained.map(({ id }) => id) : null,
    });
  }

  async function destroy() {
    await Promise.all([runtime?.env, runtime?.withoutDb, cli.watch?.needles].filter(Boolean).map((path) => rm(path, { force: true })));
    destroyStarted = true;
    const last = contexts.at(-1);
    const abort = new globalThis.AbortController();
    const stopped = last ? observeStop(aws, last, abort.signal).catch(() => null) : null;
    let stoppedTask;
    try {
      const destroyed = await eden("destroy", cfg);
      rememberDestroy("destroy", destroyed);
      // With no deployment context the provider never activated: when a rolled-back first create is cleaned
      // up by Eden itself, nothing is left to destroy and the correct answer is `absent`, not `destroyed`.
      assert(destroyed.ok && !destroyed.deployment);
      if (last) assert(destroyed.status === "destroyed");
      else assert(["destroyed", "absent"].includes(destroyed.status), `unexpected destroy status ${destroyed.status}`);
      providerDestroyed = true;
      if (last) {
        assertRetention(destroyed, last);
        stoppedTask = await Promise.race([stopped, delay(10_000, null, { signal: abort.signal })]);
        assert(stoppedTask && memoryTaskOk(stoppedTask));
        observed.set(stoppedTask.taskArn, stoppedTask);
      } else {
        // With no deployment context the provider never activated: a first create that rolled back is deleted with
        // its retained storage policy intact, so the destroy answers the file system and log group the stack delete
        // kept. The harness accepts exactly the list the CLI names, reads each one back live, and keeps only what
        // carries this run's exact tags for the retention cleanup — an entry the reads cannot prove is a failure,
        // never a silent skip. Entries that are neither a file system id nor a log group reference (the external
        // network dependencies Eden never deletes) are not receipts.
        assert(Array.isArray(destroyed.retained));
        // The receipts collect before the list is accepted: a proof failure partway leaves the run unreconciled,
        // with the verified few still deleted by the retention cleanup and the rest for the end-sweep.
        const receipts = [];
        for (const { id } of destroyed.retained) {
          const isFile = /^fs-[0-9a-f]+$/u.test(id);
          const isLog = id.startsWith("arn:aws:logs:") || id.startsWith("/");
          if (!isFile && !isLog) continue;
          const receipt = isFile ? await readFileSystem(aws, scope, id) : await readLogGroup(aws, scope, logArn(scope, id.replace(/^arn:aws:logs:[^:]+:[^:]+:log-group:/u, "")));
          assert(receipt, `The destroy's retained ${id} did not read back.`);
          assert(receipt.tags[runKey] === runId, `The destroy's retained ${id} is not tagged for this run.`);
          receipts.push(receipt);
        }
        noContextRetained = receipts;
      }
    } finally {
      abort.abort();
    }
  }

  async function proveAbsence() {
    return await proveDestroyed(aws, scope, contexts, absenceTimeout === undefined ? {} : { timeout: absenceTimeout });
  }

  async function repeatDestroy() {
    const again = await eden("destroy", cfg);
    rememberDestroy("destroy-rerun", again);
    assert(again.ok && again.status === "absent" && !again.deployment);
    assertRetention(again, contexts.at(-1));
    const ids = (command) => [...summary.destroyResults.find((item) => item.command === command).retained].sort();
    assert.deepEqual(ids("destroy-rerun"), ids("destroy"), "The destroy rerun did not list the same retained ids.");
  }

  try {
    await step("SCOPE", async () => {
      assert(await pinScope(aws, scope) !== await pinScope(deployAws, scope));
    });
    await step("SETUP", async () => {
      scratch = await mkdtemp(join(tmpdir(), "eden-live-aws-"));
      project = await prepare(scratch, scope.region);
      revision = "eden-aws-live-initial";
    });
    await step("START_SWEEP", async () => {
      summary.startSweep = await sweep(aws, scope, { apply: true });
      assert(summary.startSweep.ok);
      startSwept = true;
    });
    const db = await step("FIXTURE", async () => {
      const fixture = await startDatabase(aws, scope, tracks, runId, tags);
      needles.push(...fixture.needles);
      summary.fixtureStackId = tracks.stack.id;
      await createLookalike(aws, scope, tracks, `/eden/${name}-foreign-manager`, { [managerKey]: managerValue });
      await createLookalike(aws, scope, tracks, `/eden/${name}-foreign-expiry`, { [expiryKey]: "2000-01-01T00:00:00.000Z" });
      runtime = await writeRuntimeFiles(scratch, auth, fixture.dbUrl);
      return fixture;
    });
    await step("DOCKER", async () => { cli = await setupCli(scratch, needles); });
    cfg = join(scratch, "aws.json");
    const {
      profile, account, region, vpc, subnets, hostname, certificateArn,
    } = scope;
    const providerConfig = { profile, account, region, vpc, subnets, hostname, certificateArn, dbSecurityGroup: db.clientGroup };
    await writeFile(cfg, JSON.stringify(providerConfig), { mode: 0o600, flag: "wx" });
    const bad = join(scratch, "wrong-account.json");
    const other = account === "000000000000" ? "999999999999" : "000000000000";
    await writeFile(bad, JSON.stringify({
      ...providerConfig, account: other, certificateArn: certificateArn.replace(":" + account + ":", ":" + other + ":"),
    }), { mode: 0o600, flag: "wx" });
    const before = await step("PREFLIGHT_ABSENCE", async () => {
      const inventory = await sweep(aws, scope, { runId });
      assert(inventory.ok);
      return inventory.runResources.map(({ id }) => id).sort();
    });
    await step("PREFLIGHT_SCOPE", async () =>
      expectedRefusal(await eden("preflight", bad, runtime.env), "AWS-ACCESS", "EVE_AWS_SCOPE_MISMATCH"));
    await step("PREFLIGHT_DB", async () =>
      expectedRefusal(await eden("preflight", cfg, runtime.withoutDb), "AWS-NETWORK", "EVE_AWS_POSTGRES_UNAVAILABLE"));
    await step("PREFLIGHT_ABSENCE", async () => {
      const inventory = await sweep(aws, scope, { runId });
      assert(inventory.ok);
      assert.deepEqual(inventory.runResources.map(({ id }) => id).sort(), before);
    });
    const selected = await trial();
    await step("MEMORY", () => assert(selected.ok));
    summary.memoryMiB = SERVING_MEMORY_MIB;
    await step("RESTART", async () => {
      const existing = new Set((await rememberTasks(selected.current)).map(({ taskArn }) => taskArn));
      const window = await restartWindow(aws, scope, selected.current);
      const replacement = await restart(aws, scope, selected.current, { window });
      const context = { ...selected.current, active: replacement };
      contexts.push(context);
      await app.health(context.d, needles);
      await app.checkSentinel(context.d, auth, sentinel, revision, needles);
      const restarted = await rememberTasks(context);
      assert(restarted.every(({ taskArn }) => existing.has(taskArn) || taskArn === replacement.taskArn) &&
        memoryTaskOk(observed.get(selected.current.active.taskArn)) && memoryTaskOk(observed.get(replacement.taskArn)));
      await untilRestartLogs(context);
      summary.restart = { before: selected.current.active.taskArn, after: replacement.taskArn, window };
    });
    await step("DESTROY", destroy);
    await step("DESTROY_REPEAT", repeatDestroy);
    await step("ABSENCE", async () => {
      safeRetentions = await proveAbsence();
      summary.retained = [safeRetentions.efs.id, safeRetentions.log.id];
    });
    await step("SECRETS", async () => {
      await scanLogs(aws, safeRetentions.log, needles);
      assert(!existsSync(cli.watch.leak));
      await assertCleanRecords(join(project, awsRecords), needles);
    });
    await step("FOREIGN_SURVIVAL", async () => {
      await assertLookalikes(aws, scope, tracks);
      const db = await readDatabase(aws, scope, tracks.stack.name);
      assert(db?.DbiResourceId === tracks.stack.databaseResource && db?.DBInstanceStatus === "available");
    });
    summary.ok = true;
  } catch {
    summary.error ??= problem("SETUP");
  } finally {
    const failures = [];
    const remaining = [];
    let recovery;
    async function cleanup(name, operation) {
      try { await operation(); return true; } catch (cause) {
        failures.push(name);
        await rememberCleanupCause(name, cause);
        return false;
      }
    }
    // The harness's own secret files go first, whatever happens later: they are never part of what recovery keeps.
    if (runtime !== undefined) await cleanup("harness-secrets", async () => {
      for (const file of [runtime.env, runtime.withoutDb]) await rm(file, { force: true });
    });
    if (providerTouched && !providerAmbiguous && !destroyStarted) await cleanup("provider-destroy", async () => {
      await destroy();
      if (contexts.length) {
        await repeatDestroy();
        safeRetentions = await proveAbsence();
      }
    });
    // A destroy that never activated reconciles through the retained list the CLI named, not the absence proof:
    // the proof needs a deployment context the rolled-back create never produced.
    if (providerTouched && !safeRetentions && noContextRetained === undefined) {
      failures.push("provider-reconciliation");
      // Eden's own proof of deletion stands on its own: the provider is listed as remaining only when Eden never proved it
      // gone, while every native resource the harness's own proof still found stays listed whatever Eden answered.
      if (!providerDestroyed) {
        remaining.push({ kind: "provider", selector: environment + "/" + name, ...(contexts.length && { id: contexts.at(-1).stack.id }) });
      }
      await cleanup("provider-recovery", async () => {
        recovery = await keepRecovery(scratch, project, cfg, edenArgs("destroy", cfg), edenOptions(), needles);
      });
      if (recovery) await checkRecovery(recovery, needles, cleanup);
    }
    // The receipts the retention cleanup deletes come from Eden's own absence proof on a deployed run, or from the
    // destroy's retained list on a run that never activated: both were read back live and proved tagged for this run.
    const retentions = safeRetentions ? [safeRetentions.efs, safeRetentions.log] : (noContextRetained ?? []);
    for (const receipt of retentions) {
      if (!await cleanup("provider-retention", () => deleteOrphan(aws, scope, receipt, evidenceOptions()))) {
        remaining.push({ kind: receipt.kind, id: receipt.id });
      }
    }
    // An ambiguous provider's service can still run with the fixture's client security group on its task interfaces, so the
    // fixture stack's delete would fail; this run's Eden stack goes first, by its proved tags.
    const runStackGone = !(providerTouched && providerAmbiguous && tracks.stack?.id) || await cleanup("provider-stack", async () => {
      const removed = await deleteRunStack(aws, deployAws, scope, { runId, except: tracks.stack.id, ...evidenceOptions() });
      summary.providerStackRemoved = removed;
      const left = remaining.filter((item) => item.kind === "provider" || !removed.some(({ id }) => id === item.id));
      remaining.splice(0, remaining.length, ...left);
    });
    if (tracks.stack) {
      const receipt = tracks.stack;
      // A refused Eden-stack cleanup leaves its service holding the fixture's network, so the fixture stack stays too.
      if (!runStackGone || !await cleanup("fixture-stack", () => removeDatabase(aws, scope, receipt))) {
        remaining.push({ kind: "stack", id: receipt.id ?? receipt.name });
      }
    }
    if (startSwept) await cleanup("end-sweep", async () => {
      summary.endSweep = await sweep(aws, scope, { apply: true, runId, ...evidenceOptions() });
      remaining.push(...(summary.endSweep.runResources ?? []).filter(({ id }) => !remaining.some((item) => item.id === id)));
      assert(summary.endSweep.ok && summary.endSweep.runResources.length === 0);
      await assertLookalikes(aws, scope, tracks);
    });
    for (const receipt of tracks.lookalikes) {
      if (!await cleanup("look-alike", () => removeLookalike(aws, scope, receipt))) {
        remaining.push({ kind: "logs", id: receipt.id });
      }
    }
    // The only replayable provider state is never deleted while Eden has not proved the target gone.
    const kept = providerTouched && !safeRetentions && project && existsSync(join(project, awsRecords));
    if (scratch && !recovery && !kept) await cleanup("scratch", () => rm(scratch, { recursive: true, force: true }));
    summary.exits = [...observed.values()].filter((task) => task.lastStatus === "STOPPED").map((task) => ({
      taskArn: task.taskArn, code: task.stopCode, exits: task.containers?.map(({ exitCode }) => exitCode),
    }));
    summary.cleanup = failures.length ? { ok: false, ...problem("CLEANUP"), failures, remaining, ...(recovery && { recovery }) } : { ok: true };
    summary.ok &&= summary.cleanup.ok;
    if (!summary.cleanup.ok) summary.error ??= problem("CLEANUP");
  }
  try { assertNoSecrets(JSON.stringify(summary), needles, "harness summary"); } catch {
    const directory = summary.cleanup.recovery?.directory;
    const kept = typeof directory === "string" && (() => { try { assertNoSecrets(directory, needles, "recovery path"); return true; } catch { return false; } })();
    return { ok: false, error: problem("SECRETS"),
      ...(summary.cleanup.ok ? { cleanup: { ok: true } } : kept ? { cleanup: { ok: false, recovery: { directory } } } : {}) };
  }
  return summary;

  async function untilRestartLogs(context) {
    const id = context.active.taskArn.split("/").at(-1);
    const end = Date.now() + 60_000;
    do {
      const events = await scanLogs(aws, context.log, needles);
      if (events.some(({ logStreamName, message }) => logStreamName.endsWith("/" + id) &&
        message.startsWith("EDEN_AWS_LIVE_SAMPLE "))) return;
      await delay(1500);
    } while (Date.now() < end);
    throw new Error("Missing ECS restart logs.");
  }
}

if (entrypoint(import.meta.url) && process.argv[3] === "--recover") {
  const [enable, , directory, ...extra] = process.argv.slice(2);
  let output;
  try {
    assert(enable === "--live" && directory && !extra.length);
    output = existsSync(internal) ? await recoverDestroy(resolve(directory)) : { unavailable: true };
  } catch {
    output = undefined;
  }
  if (output?.unavailable || output === undefined || !output.stdout) {
    process.stdout.write(JSON.stringify({ ok: false, error: problem("RECOVER",
      output?.unavailable ? { providerCode: "INTERNAL_PROVIDER_NOT_BUILT" } : undefined) }) + "\n");
    process.exitCode = 1;
  } else {
    process.stdout.write(output.stdout.endsWith("\n") ? output.stdout : output.stdout + "\n");
    process.exitCode = output.exit === 0 ? 0 : 1;
  }
} else if (entrypoint(import.meta.url)) {
  let result;
  try {
    const [enable, flag, config, ...extra] = process.argv.slice(2);
    assert(enable === "--live" && flag === "--config" && config && !extra.length);
    const scope = await readConfig(resolve(config), true);
    if (!existsSync(internal)) {
      result = { ok: false, error: problem("DEPLOY", { providerCode: "INTERNAL_PROVIDER_NOT_BUILT" }) };
    } else {
      let aws, deployAws;
      try {
        aws = await createAws(scope, scope.fixtureProfile);
        deployAws = await createAws(scope, scope.profile);
      } catch {
        result = { ok: false, error: problem("SCOPE") };
      }
      if (!result) {
        let stopped = false;
        process.on("SIGINT", () => { stopped = true; });
        process.on("SIGTERM", () => { stopped = true; });
        result = await runHarness(scope, { aws, deployAws, interrupted: () => stopped });
      }
    }
  } catch {
    result = { ok: false, error: problem("CONFIG") };
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.ok ? 0 : 1;
}

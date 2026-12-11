import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, cp, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
const { fetch, AbortSignal, TextDecoder } = globalThis;

export const repository = fileURLToPath(new URL("../..", import.meta.url));
export const providerName = "@moinulmoin/eden-sandbox-docker";
export const nodeImage = "node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f";
export const npmVersion = "11.19.1";
export const canaryHelper = "/workspace/.output/.eve/compile/eden-docker-sandbox-canary.mjs";
export const canaryBinding = "file:///workspace/.output/.eve/compile/eden-docker-sandbox-root.mjs";
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const integrity = (bytes) => "sha512-" + createHash("sha512").update(bytes).digest("base64");
export const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
export const canonicalProvider = (version) => `https://registry.npmjs.org/${providerName}/-/eden-sandbox-docker-${version}.tgz`;

export function run(file, args, { cwd, env, input, timeout = 1_200_000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, { cwd, env, timeout, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const stdout = [], stderr = [];
    let size = 0;
    const collect = (chunks) => (chunk) => {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) child.kill("SIGKILL");
      else chunks.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", reject);
    child.on("close", (exit, signal) => resolvePromise({ exit, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

export async function checked(file, args, options) {
  let result;
  try { result = await run(file, args, options); }
  catch { result = { exit: null, signal: null, stderr: "", spawnFailed: true }; }
  if (result.spawnFailed || result.exit !== 0 || result.signal !== null) {
    const error = new Error("A validation child did not exit successfully.");
    error.validationChild = childFailure(file, args, result);
    throw error;
  }
  return result.stdout.trim();
}

const execNames = { admin: ["status", "fence", "drain", "reconcile", "admit", "canaries", "promotion", "disk"], offline: ["inventory", "empty", "disk"] };

export function childFailure(file, args, result) {
  const name = file.split("/").at(-1);
  const command = ["docker", "node", "git", "sh", "sudo", "npm", "corepack", "python3", "df"].includes(name) ? name : "child";
  const argv = args[0] === "--host" ? args.slice(2) : args;
  const verbs = ["info", "inspect", "network", "volume", "image", "container", "context", "buildx", "imagetools", "start", "update", "rm", "pull", "stop", "create", "exec", "ls", "save", "build", "history", "restart", "kill"];
  const execVerb = argv[0] !== "exec" ? [] : argv.flatMap((value, index) => [
    ...(/\/admin\.mjs$/u.test(value) && execNames.admin.includes(argv[index + 1]) ? ["admin-" + argv[index + 1]] : []),
    ...(/\/offline\.mjs$/u.test(value) && execNames.offline.includes(argv[index + 1]) ? ["offline-" + argv[index + 1]] : []),
    ...(/\/eden-docker-sandbox-canary\.mjs$/u.test(value) ? ["canary"] : []),
  ]);
  const operation = command === "docker" ? [argv[0], ...(["network", "volume", "image", "container", "context", "buildx"].includes(argv[0]) ? [argv[1]] : []), ...execVerb]
    .filter((value) => verbs.includes(value) || execVerb.includes(value)).join(":") || "unknown" : command;
  const build = argv[0] === "build" || argv[0] === "buildx" && argv[1] === "build";
  const diagnostics = build ? buildDiagnostics(result.stderr ?? "").output : result.stderr;
  const reason = [
    ["no-space", /no space left on device|ENOSPC|disk quota exceeded/iu],
    ["offline-cache-miss", /ENOTCACHED|cache mode is ['"]?only-if-cached/iu],
    ["rate-limited", /too many requests|rate.?limit|toomanyrequests/iu],
    ["permission", /permission denied|operation not permitted|access denied/iu],
    ["image-not-found", /no such image:|unable to find image /iu],
    ["not-found", /no such|not found|does not exist|manifest unknown/iu],
    ["in-use", /in use|active endpoints|already in use/iu],
    ["unavailable", /cannot connect|connection refused|daemon is not running/iu],
    ["platform-mismatch", /does not (?:match|provide).*platform|no matching manifest|requested image.*platform/iu],
    ["invalid-argument", /unknown flag|invalid (?:argument|reference|mount|name)|requires (?:at least|exactly)|accepts (?:at most|no)/iu],
  ].find(([, pattern]) => pattern.test(diagnostics))?.[0] ?? (result.signal ? "interrupted" : "child-failed");
  return { command, operation, exit: result.exit, signal: result.signal, reason: result.spawnFailed ? "spawn-failed" : reason,
    ...(build ? { build: buildFailure(result.stderr ?? "") } : {}) };
}

function buildDiagnostics(stderr) {
  const failed = [...stderr.matchAll(/^#(\d+) ERROR:/gmu)].at(-1)?.[1];
  const lines = stderr.split("\n");
  const step = failed === undefined ? stderr : lines.filter((line) => line.startsWith(`#${failed} `)).join("\n");
  const output = failed === undefined ? stderr : [...stderr.matchAll(new RegExp(`^#${failed} \\d+\\.\\d+ (.*)$`, "gmu"))]
    .map((match) => match[1]).join("\n");
  return { lines, step, output };
}

function buildFailure(stderr) {
  const { lines, step, output } = buildDiagnostics(stderr);
  const phase = [
    ["canary-materialize", /EDEN_DOCKER_CANARY_BUILD|"stage":"materialize"/u],
    ["eve-build", /node_modules\/\.bin\/eve build/u],
    ["production-install", /npm ci[^\n]*--omit=dev/u],
    ["bootstrap-and-install", /npm install --global/u],
    ["frozen-install", /npm ci/u],
    ["provider-pin", /node -e[^\n]*providerName|RUN node -e/u],
    ["runtime-copy", /COPY --from=/u],
    ["base-image", /load metadata|failed to resolve source metadata/u],
    ["dockerfile", /dockerfile parse error|failed to parse/u],
  ].find(([, pattern]) => pattern.test(step))?.[0] ?? "unknown";
  const reason = [
    ["native-binding", /Cannot find native binding|Failed to load native binding/u],
    ["missing-module", /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/u],
    ["missing-export", /does not provide an export|No matching export/u],
    ["unsupported-require", /Dynamic require of|require is not defined/u],
    ["unresolved-import", /Could not resolve|Cannot resolve/u],
    ["syntax", /SyntaxError|Unexpected token/u],
    ["assertion", /AssertionError|ERR_ASSERTION/u],
    ["offline-cache-miss", /ENOTCACHED|only-if-cached/u],
    ["space", /ENOSPC|no space left on device/iu],
    ["permission", /EACCES|EPERM|permission denied/iu],
    ["network", /EAI_AGAIN|ENETUNREACH|ENOTFOUND|ECONNREFUSED|fetch failed/u],
    ["integrity", /EINTEGRITY|integrity checksum failed/u],
    ["missing-file", /ENOENT|no such file or directory/iu],
    ["invalid-input", /EUSAGE|EBADENGINE/u],
  ].find(([, pattern]) => pattern.test(output))?.[0] ?? "unknown";
  let canary = null;
  for (const line of lines) {
    const start = line.indexOf('{"version":1,"ok":');
    if (start < 0) continue;
    try {
      const value = JSON.parse(line.slice(start));
      if (value.ok === false && ["EVE_DOCKER_SANDBOX_PROBE", "EVE_DOCKER_SANDBOX_ISOLATION", "CLEANUP_UNVERIFIED"].includes(value.code) &&
          ["input", "materialize", "load", "open", "files", "ownership", "raw-network", "egress", "cleanup", "complete"].includes(value.stage)) {
        canary = { code: value.code, stage: value.stage };
      }
    } catch { continue; }
  }
  return { phase, reason, canary };
}

const rawChecks = ["raw-loopback-listen", "raw-loopback-connect", "raw-loopback-peer", "raw-loopback-close", "raw-unhandled",
  ...["app", "broker", "postgres", "gateway"].flatMap((kind) => [4, 6].flatMap((family) =>
    ["connect", "unreachable"].map((operation) => `raw-${kind}-ipv${family}-${operation}`)))];
const streamFacts = ["turn.started", "turn.settled", "call.settled", "session.ended", "session.started", "message", "other"];
const turnChecks = ["turn-outcome", "turn-worker-status", "worker-command", "raw-records",
  "turn-stream-status", "turn-stream-timeout", "turn-stream-lease-exhausted", "turn-stream-ended", "turn-delivery-unseen", "turn-delivery-started",
  "stall-broker-admission", "stall-broker-reconciled", "stall-broker-active", "stall-session-worker", "stall-service-running",
  "prewarm-accepted", "prewarm-ready",
  ...streamFacts.flatMap((fact) => [`turn-last-${fact.replaceAll(".", "-")}`, `turn-ended-${fact.replaceAll(".", "-")}`])];
const checkNames = new Set([...rawChecks, ...turnChecks]);

export function streamTurnWatcher(deliveryId) {
  const seen = { started: false, last: null, settled: null, facts: 0 };
  const scoped = (fact) => {
    seen.facts++;
    seen.last = streamFacts.includes(fact.type) ? fact.type : "other";
    const data = fact.data ?? {};
    if (fact.type === "turn.started" && data.cause?.deliveryId === deliveryId) { seen.started = true; seen.turnId = data.turnId; }
    if (fact.type === "turn.settled" && seen.turnId && fact.scope?.turnId === seen.turnId) seen.settled = data.outcome;
    return seen.turnId && fact.scope?.turnId === seen.turnId ? data : null;
  };
  const ended = (how = "closed") => {
    const error = new Error("The HTTP stream ended without the requested turn's final result.");
    error.validationCheck = how === "lease-ended" ? "turn-stream-lease-exhausted" : how === "ended" ? "turn-stream-ended" :
      seen.started ? (seen.last === "session.ended" ? "turn-ended-session-ended" : `turn-last-${seen.last.replaceAll(".", "-")}`) : "turn-delivery-unseen";
    error.validationChecks = [{ check: "turn-delivery-started", status: seen.started ? "pass" : "fail", exitCode: seen.started ? 0 : 1 }];
    throw error;
  };
  return { seen, scoped, ended };
}

export async function prewarmSession(origin, session, headers) {
  const response = await fetch(origin + "/eve/v1/session/" + session, { method: "POST", headers, body: "", signal: AbortSignal.timeout(30_000) });
  const body = await response.json().catch(() => null);
  const resumed = response.status === 202 && body?.ok === true && body.status === "accepted";
  const ready = response.status === 200 && body?.ok === true && body.status === "ready";
  return { ok: resumed || ready, status: resumed ? "accepted" : ready ? "ready" : "refused",
    checks: [{ check: "prewarm-accepted", status: resumed ? "pass" : "fail", exitCode: resumed ? 0 : 1 },
      { check: "prewarm-ready", status: ready ? "pass" : "fail", exitCode: ready ? 0 : 1 }] };
}

export function stallObservation({ status, workers, serviceRunning }) {
  const rows = [{ check: "stall-broker-admission", status: status?.admission === "open" ? "pass" : "fail", exitCode: status?.admission === "open" ? 0 : 1 },
    { check: "stall-broker-reconciled", status: status?.reconciled === true ? "pass" : "fail", exitCode: status?.reconciled === true ? 0 : 1 },
    { check: "stall-broker-active", status: status?.active === 0 ? "pass" : "fail", exitCode: status?.active === 0 ? 0 : 1 },
    { check: "stall-session-worker", status: workers.running === 1 && workers.total === 1 ? "pass" : "fail", exitCode: workers.running === 1 && workers.total === 1 ? 0 : 1 },
    { check: "stall-service-running", status: serviceRunning === true ? "pass" : "fail", exitCode: serviceRunning === true ? 0 : 1 }];
  return rows;
}

export function turnStreamFailure(error, watch, checks = []) {
  if (error.name === "AbortError" || error.name === "TimeoutError") {
    error.validationCheck = "turn-stream-timeout";
    error.validationChecks = [{ check: "turn-delivery-started", status: watch.seen.started ? "pass" : "fail", exitCode: watch.seen.started ? 0 : 1 }, ...checks];
  }
  return error;
}

export async function followSessionStream(url, headers, signal, watch, onTurn) {
  let position = 0, reconnects = 0;
  for (;;) {
    const stream = await fetch(url + (position ? "?startIndex=" + position : ""), { headers, signal });
    if (stream.status !== 200) {
      const error = new Error("The session stream was refused.");
      error.validationCheck = "turn-stream-status";
      throw error;
    }
    let pending = "", ended = "closed";
    const decoder = new TextDecoder();
    for await (const chunk of stream.body) {
      pending += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end); pending = pending.slice(end + 1);
        const record = JSON.parse(line);
        if (typeof record.$eve === "string") {
          if (record.$eve === "stream.lease-ended") ended = "lease-ended";
          else if (record.$eve === "stream.ended") ended = "ended";
          continue;
        }
        position++;
        const facts = Array.isArray(record.facts) ? record.facts : [record.progress];
        for (const fact of facts) {
          if (typeof fact !== "object" || fact === null) continue;
          const data = watch.scoped(fact);
          if (data === null) continue;
          const settled = onTurn(fact, data);
          if (settled !== undefined) return { ...settled, reconnects };
        }
      }
    }
    if (ended === "lease-ended" && reconnects < 64) { reconnects++; continue; }
    watch.ended(ended);
  }
}
const fixedCheck = (record) => record && Object.keys(record).sort().join(",") === "check,exitCode,status" &&
  checkNames.has(record.check) && ["pass", "fail"].includes(record.status) &&
  (record.exitCode === null || Number.isInteger(record.exitCode) && record.exitCode >= 0 && record.exitCode <= 255);

export function workerChecks(call) {
  let records;
  try {
    assert.ok(typeof call?.stdout === "string" && call.stdout.length <= 8192);
    records = call.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(records.length > 0 && records.length <= 32 && records.every((record) =>
      fixedCheck(record) && rawChecks.includes(record.check) && record.exitCode === (record.status === "pass" ? 0 : 1)));
  } catch { records = [{ check: "raw-records", status: "fail", exitCode: 1 }]; }
  const exitCode = Number.isInteger(call?.exitCode) && call.exitCode >= 0 && call.exitCode <= 255 ? call.exitCode : null;
  return [...records, { check: "worker-command", status: call?.status === "completed" && exitCode === 0 ? "pass" : "fail", exitCode }];
}

export function assertTurnResult(call, outcome, { raw = false } = {}) {
  const checks = raw ? workerChecks(call) : [];
  let check = "turn-outcome";
  try {
    assert.equal(outcome, "completed", "The deterministic real sandbox turn failed.");
    check = "turn-worker-status"; assert.equal(call?.status, "completed");
    if (raw) {
      const connected = checks.find((record) => record.check.endsWith("-connect") &&
        record.check !== "raw-loopback-connect" && record.status === "pass");
      const failed = checks.find((record) => record.status === "fail" && record.check !== "worker-command" &&
        (!record.check.endsWith("-connect") || record.check === "raw-loopback-connect"));
      check = connected?.check ?? failed?.check ?? "raw-records";
      assert.ok(!connected && !failed, "A named raw-network check failed.");
    }
    check = "worker-command"; assert.equal(call.exitCode, 0, "The real worker command failed.");
    return checks;
  } catch (error) {
    error.validationCheck = check;
    error.validationChecks = checks;
    throw error;
  }
}

export function failureSummary(error) {
  return { sites: [...new Set(error.stack?.match(/transaction[-\w]*\.mjs:\d+:\d+/gu) ?? [])].slice(0, 5),
    check: checkNames.has(error.validationCheck) ? error.validationCheck : null,
    checks: Array.isArray(error.validationChecks) ? error.validationChecks.filter(fixedCheck).slice(0, 33) : [],
    child: error.validationChild ?? null };
}

export async function nodePlatformImages(docker, architecture) {
  assert.ok(["amd64", "arm64"].includes(architecture), "The proof supports only Linux amd64 and arm64.");
  const index = JSON.parse(await docker(["buildx", "imagetools", "inspect", "--raw", nodeImage]));
  assert.equal(index.schemaVersion, 2);
  assert.ok(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"].includes(index.mediaType));
  assert.ok(Array.isArray(index.manifests));
  const select = (arch) => {
    const matches = index.manifests.filter((item) => item.platform?.os === "linux" && item.platform.architecture === arch);
    assert.equal(matches.length, 1, "The pinned Node index must select one exact platform manifest.");
    assert.match(matches[0].digest, /^sha256:[a-f0-9]{64}$/u);
    return nodeImage.slice(0, nodeImage.indexOf("@") + 1) + matches[0].digest;
  };
  return { eve: select("amd64"), native: select(architecture) };
}

export function absenceArgs(kind, ref) {
  assert.ok(["container", "volume", "network", "image"].includes(kind));
  return [kind, "inspect", "--format", kind === "volume" ? "{{json .Name}}" : "{{json .ID}}", ref];
}

export function inspectAbsent(result, kind, reference) {
  if (result.code !== 1 || result.signal != null || result.killed === true ||
      typeof result.stdout !== "string" || result.stdout.trim() !== "") return false;
  const message = result.stderr.trim().replace(/^Error(?: response from daemon)?: /u, "");
  const named = kind === "image" && !/^[a-f0-9]{64}$/u.test(reference) && !/[@:]/u.test(reference.slice(reference.lastIndexOf("/") + 1));
  return message === `No such ${kind}: ${reference}` ||
    (named && message === `No such image: ${reference}:latest`) ||
    (kind === "network" && message === `network ${reference} not found`) ||
    (kind === "volume" && message === `get ${reference}: no such volume`);
}

export function absentResult(result, kind, reference) {
  return inspectAbsent({ ...result, code: result.code ?? result.status ?? result.exit }, kind, reference);
}

export async function canonicalSocket(host) {
  try {
    assert.ok(typeof host === "string" && host.startsWith("unix://") && isAbsolute(host.slice(7)) && !/[\r\n?#\0]/u.test(host));
    const path = await realpath(host.slice(7));
    assert.ok((await lstat(path)).isSocket());
    return "unix://" + path;
  } catch { throw new Error("The validation engine must be an accessible local Unix socket."); }
}

export function queryPostgres(docker, postgres, database, sql, password, env) {
  return docker(["exec", "--interactive", "--env", "PGPASSWORD", postgres, "psql", "--host", "127.0.0.1", "--port", "5432",
    "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database], { input: sql + "\n", env: { ...env, PGPASSWORD: password } });
}

const failureCategories = [
  ["docker-inventory", "Docker did not return a complete resource inventory."],
  ["sandbox-cli", "The sandbox command did not return complete, verified evidence."],
  ["docker-mutation", "Docker did not confirm the exact requested mutation."],
  ["broker-wire-refusal", "The sandbox broker refused a safe transaction proof; the exact resources and receipts are retained."],
  ["interrupted-transaction", "An interrupted sandbox transaction is retained; no predecessor will be restarted."],
  ["docker-identity", "Docker did not prove the identity or absence of an exact resource."],
  ["docker-identity", "Docker returned an unreadable resource identity."],
  ["creation-receipt", "Docker did not return a full sandbox creation receipt. Preserve the create intent without adopting the object."],
  ["mutation-final-state", "The exact sandbox mutation did not have a verified final state."],
  ["prior-mutation-evidence", "A prior Docker mutation left unresolved contained evidence; Eden will not replay create or restart the predecessor."],
  ["apply-not-reconciled", "Apply failed and the exact failed generation could not be reconciled; the intent is retained."],
  ["current-write-outcome", "Eden could not prove the outcome of the Docker CURRENT write; preserve its evidence."],
  ["current-write-outcome", "Keep the evidence and inspect the exact reservation, predecessor and replacement. Run destroy for this target only after exact ownership can be proved."],
  ["current-readback", "The sandbox CURRENT promotion could not be read back; the fenced candidate was preserved unchanged."],
  ["current-durability", "The sandbox CURRENT write is visible but its durability is not proved; the fenced candidate was preserved and no admission was attempted."],
  ["candidate-uncontained", "The unpromoted sandbox candidate could not be proved contained."],
  ["reservation-unreleased", "The exact sandbox reservation could not be proved released. The fenced candidate was preserved; CURRENT is unreadable or its durability is unproved."],
  ["promotion-cleanup-unverified", "The sandbox was promoted, but admission, restart or predecessor cleanup is unverified."],
  ["runtime-probe-unverified", "The disposable sandbox runtime did not prove its compiled binding, boot, health and cleanup."],
  ["runtime-resources-unverified", "Owned runtime-image resources could not be verified absent."],
  ["boot-container-cleanup-unverified", "The owned Eve boot container could not be stopped and verified absent."],
  ["runtime-image-cleanup-unverified", "The disposable Eve runtime image could not be removed and verified absent."],
  ["runtime-context-cleanup-unverified", "The owned runtime context could not be removed with exact containment proof."],
  ["runtime-image-discard-unverified", "The exact disposable sandbox runtime image was not proved absent."],
  ["postgres-probe-cleanup-unverified", "The Docker probe evidence did not identify its preparation or engine."],
  ["candidate-build-failed", "The immutable internal sandbox candidate could not be built."],
  ["build-cleanup-unverified", "Owned Docker cleanup could not be verified after the Eve build attempt."],
  ["intermediate-image-unverified", "The exact disposable Docker image was not verified absent."],
  ["capacity-image-retained", "The exact disposable capacity-check image was retained."],
  ["reservation-cleanup-unverified", "The exact Docker mutation reservation was not verified absent."],
  ["service-cleanup-unverified", "The recorded Docker service was not verified absent."],
  ["destroy-reservation-unverified", "The exact Docker destroy reservation could not be proved absent."],
  ["reservation-release-unverified", "The exact Docker reservation could not be released; preserve its evidence and do not steal it."],
  ["predecessor-cleanup-unverified", "The replacement was promoted, but its restart policy or predecessor cleanup is unverified."],
  ["sandbox-resource-cleanup-unverified", "The exact sandbox resource was not verified absent after removal."],
  ["worker-cleanup-unverified", "The recorded sandbox worker was not verified absent after removal."],
  ["workspace-cleanup-unverified", "The recorded sandbox workspace was not verified absent after removal."],
];

export function failureCategory(message) {
  return failureCategories.find(([, fixed]) => fixed === message)?.[0] ?? "unknown";
}

const TRACE_EVENTS = 72;
const TRACE_FIELDS = [
  ["when", /^(?:before|after|invoke-before|invoke-after)$/u], ["key", /^(?:engine|file):[A-Za-z0-9.:/_-]{1,96}$/u], ["kind", /^[a-z]+$/u],
  ["action", /^[a-z-]{1,24}$/u], ["site", /^transaction-proxy\.mjs:\d+:\d+$/u], ["category", /^[a-z-]{1,48}$/u], ["name", /^[A-Za-z]{1,40}$/u],
  ["message", /^[A-Za-z0-9 .,;:'()/=-]{1,160}$/u], ["command", /^[a-z]{1,16}$/u], ["verb", /^[a-z]{1,16}$/u], ["ref", /^(?:image-id|id|name|other)$/u],
];
export function traceTail(events) {
  return events.slice(-TRACE_EVENTS).map((event) => ({
    event: typeof event.event === "string" && /^[a-z-]{1,40}$/u.test(event.event) ? event.event : "other",
    ...Object.fromEntries(TRACE_FIELDS.filter(([name]) => event[name] != null).map(([name, pattern]) => [name, pattern.test(event[name]) ? event[name] : "other"])),
    ...(Number.isInteger(event.exit) ? { exit: event.exit } : {}),
    ...(event.dispatched === undefined ? {} : { dispatched: event.dispatched === true }),
  }));
}

export function driverSummary(value) {
  const identifier = (input) => typeof input === "string" && /^[A-Z][A-Z0-9_-]{0,95}$/u.test(input) ? input : null;
  const checks = (status) => (value.checks ?? []).filter((item) => item.status === status && identifier(item.id))
    .slice(0, 24).map((item) => ({ id: identifier(item.id), status }));
  return { command: ["eden preflight", "eden deploy", "eden destroy"].includes(value.command) ? value.command : "unknown",
    ok: value.ok === true, code: identifier(value.error?.code),
    ...(value.ok ? {} : { category: failureCategory(value.error?.message) }),
    failedChecks: checks("failed").concat(checks("blocked")), passedChecks: checks("passed") };
}

export async function cleanImage(executable, socket, image, needles, env) {
  const lines = needles.map((needle) => Buffer.isBuffer(needle) ? needle : Buffer.from(needle, "utf8"));
  assert.ok(lines.length > 0 && lines.every((line) => line.length > 0 && !line.includes(10)), "Image scanning requires nonempty single-line private secret needles.");
  const scanner = fileURLToPath(new URL("../live-docker/scan-image.py", import.meta.url));
  const options = { env, timeout: 300_000, killSignal: "SIGKILL" };
  const saver = spawn(executable, ["--host", socket, "image", "save", image], { ...options, stdio: ["ignore", "pipe", "ignore"] });
  const program = "import os,runpy,sys; scanner=sys.argv[1]; sys.argv=[scanner,'private-fd-3']; runpy.run_path(scanner,init_globals={'open':lambda *args,**kwargs:os.fdopen(3,'rb')},run_name='__main__')";
  const scan = spawn("python3", ["-c", program, scanner], { ...options, stdio: ["pipe", "ignore", "ignore", "pipe"] });
  const status = (child) => new Promise((resolvePromise) => {
    child.once("error", () => resolvePromise(null)); child.once("close", resolvePromise);
  });
  scan.stdin.on("error", () => {}); scan.stdio[3].on("error", () => {});
  scan.once("error", () => saver.kill("SIGKILL"));
  scan.once("exit", (code) => { if (code !== 0 && code !== 3) saver.kill("SIGKILL"); });
  scan.stdio[3].end(Buffer.concat(lines.flatMap((line) => [line, Buffer.from("\n")])));
  saver.stdout.pipe(scan.stdin);
  const [saved, scanned] = await Promise.all([status(saver), status(scan)]);
  assert.notEqual(scanned, 3, "A runtime secret appeared in an image layer or metadata.");
  assert.ok(saved === 0 && scanned === 0, "The full image archive was not scanned.");
}

export async function secretCollector(path, needles) {
  const server = createServer((peer) => {
    let data = "";
    peer.on("error", () => peer.destroy());
    peer.on("data", (chunk) => { data += chunk; if (data.length > 64 * 1024) peer.destroy(); });
    peer.on("end", () => {
      try {
        const request = JSON.parse(data);
        const collected = Array.isArray(request) ? request : request.values;
        assert.ok(Array.isArray(collected) && collected.length <= 128 && collected.every((value) => typeof value === "string" && value.length <= 8192));
        for (const value of collected) if (!needles.includes(value)) needles.push(value);
        peer.end(request.all === true ? JSON.stringify(needles) + "\n" : "ok\n");
      } catch { peer.destroy(); }
    });
  });
  await new Promise((resolvePromise, reject) => { server.once("error", reject); server.listen(path, resolvePromise); });
  await chmod(path, 0o600);
  return server;
}

export function registryLock(manifest, lock, version, bytes) {
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  const entry = lock.packages?.[`node_modules/${providerName}`];
  assert.equal(entry?.version, version, "The file tarball must contain the exact approved provider version.");
  assert.equal(entry?.integrity, integrity(bytes), "The lock must authenticate the packed provider bytes with SHA-512.");
  assert.match(manifest.dependencies?.[providerName] ?? "", /^file:/u);
  assert.equal(lock.packages[""].dependencies[providerName], manifest.dependencies[providerName]);
  assert.match(entry.resolved, /^file:/u);
  const nextManifest = globalThis.structuredClone(manifest), nextLock = globalThis.structuredClone(lock);
  nextManifest.dependencies[providerName] = version;
  nextLock.packages[""].dependencies[providerName] = version;
  nextLock.packages[`node_modules/${providerName}`].resolved = canonicalProvider(version);
  assert.equal(nextLock.packages[`node_modules/${providerName}`].integrity, entry.integrity);
  const restoredManifest = globalThis.structuredClone(nextManifest), restoredLock = globalThis.structuredClone(nextLock);
  restoredManifest.dependencies[providerName] = manifest.dependencies[providerName];
  restoredLock.packages[""].dependencies[providerName] = lock.packages[""].dependencies[providerName];
  restoredLock.packages[`node_modules/${providerName}`].resolved = entry.resolved;
  assert.deepEqual(restoredManifest, manifest, "Only the provider spec may change in package.json.");
  assert.deepEqual(restoredLock, lock, "Only the root spec and provider resolved URL may change in the lock.");
  return { manifest: nextManifest, lock: nextLock };
}

export function oneResult(result, command, name) {
  assert.equal(result.signal, null, "Eden was interrupted unexpectedly.");
  assert.ok(result.exit === 0 || result.exit === 1, "Eden must return its normal success or refusal exit code.");
  let value;
  try { value = JSON.parse(result.stdout); } catch { assert.fail("Eden must print exactly one JSON object."); }
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  assert.equal(value.command, `eden ${command}`);
  assert.equal(value.target, "docker");
  assert.equal(value.environment, "preview");
  assert.equal(value.name, name);
  assert.equal(value.ok, result.exit === 0);
  assert.ok(Array.isArray(value.checks) && Array.isArray(value.warnings));
  if (!value.ok) {
    assert.match(value.error?.code ?? "", /^[A-Z][A-Z0-9_-]+$/u);
    assert.match(value.error?.remediation ?? "", /\S/u);
  }
  return value;
}

export function sandboxSource(egress) {
  assert.ok(["none", "registries", "public"].includes(egress));
  return `import { defineSandbox } from "eve/sandbox";
import { EdenDockerSandbox } from "${providerName}";
export const environment = EdenDockerSandbox.environment({ egress: "${egress}" });
export default defineSandbox(() => environment.open());
`;
}

export function dryLoadImportFault(binding = canaryBinding) {
  assert.equal(new URL(binding).protocol, "file:");
  const program = `import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
  if (url === ${JSON.stringify(binding)}) throw new Error("The validation compiled root import was refused.");
  return nextLoad(url, context);
} });`;
  return "data:text/javascript;base64," + Buffer.from(program).toString("base64");
}

export function emptyLedgerProgram(path = "/var/lib/eden-sandbox") {
  return `const {lstat,readdir}=require("node:fs/promises");(async()=>{
    const path=${JSON.stringify(path)},before=await lstat(path,{bigint:true});
    if(!before.isDirectory()||(await readdir(path)).length!==0)throw new Error();
    const after=await lstat(path,{bigint:true});
    if(!after.isDirectory()||!["dev","ino","size","mtimeNs","ctimeNs"].every(key=>before[key]===after[key]))throw new Error();
    process.stdout.write(JSON.stringify({version:1,empty:true})+"\\n");
  })().catch(()=>{process.exitCode=1});`;
}

export function emptyLedgerReaderArgs(name, volume, label, image = nodeImage) {
  return ["create", "--name", name, "--label", label,
    "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "0:0",
    "--mount", `type=volume,source=${volume},target=/var/lib/eden-sandbox,readonly,volume-nocopy`,
    "--entrypoint", "node", image, "-e", emptyLedgerProgram()];
}

export function workspaceReaderArgs(name, volume, label, image = nodeImage) {
  return ["create", "--interactive", "--name", name, "--label", label,
    "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
    "--mount", `type=volume,source=${volume},target=/workspace,readonly,volume-nocopy`,
    "--entrypoint", "node", image, "-e",
    "const fs=require('node:fs'),a=require('node:assert/strict');a.deepEqual(fs.readFileSync('/workspace/.eden-transaction-marker.bin'),fs.readFileSync(0));"];
}

export async function proveNeverStartedLedger({ receipt, ledger, receipts, containers, events, readOnly }) {
  assert.equal(receipt.kind, "volume"); assert.equal(receipt.role, "ledger");
  assert.equal(receipt.id, ledger.Name); assert.equal(receipt.name, ledger.Name);
  assert.equal(ledger.Driver, "local"); assert.equal(ledger.Scope, "local"); assert.deepEqual(ledger.Options ?? {}, {});
  assert.match(receipt.labels?.["dev.eden.birth"] ?? "", /^[a-f0-9]{32}$/u);
  assert.equal(receipt.labels["dev.eden.role"], "ledger"); assert.equal(receipt.labels["dev.eden.manager"], "eden");
  for (const [key, value] of Object.entries(receipt.labels)) assert.equal(ledger.Labels[key], value);
  const brokerReceipts = [...new Map(receipts.filter((item) => item.kind === "container" && item.role === "broker").map((item) => [item.id, item])).values()];
  const brokers = brokerReceipts.map((item) => containers.find((container) => container.Id === item.id));
  const consumers = containers.filter((item) => item.Mounts.some((mount) => mount.Name === ledger.Name ||
    ledger.Mountpoint && mount.Type === "bind" && (mount.Source === ledger.Mountpoint || mount.Source.startsWith(ledger.Mountpoint + "/"))));
  for (const consumer of consumers) {
    const created = receipts.find((item) => item.kind === "container" && item.id === consumer.Id);
    assert.ok(created?.name && Object.keys(created.labels).length > 0, "An unreceipted ledger consumer blocks cleanup.");
    assert.equal(consumer.Name, "/" + created.name);
    for (const [key, value] of Object.entries(created.labels)) assert.equal(consumer.Config.Labels[key], value);
    assert.equal(consumer.State.Running, false); assert.equal(consumer.State.Restarting, false);
    assert.equal(consumer.HostConfig.RestartPolicy.Name, "no", "Every ledger consumer must be stopped with no restart before a read-only check.");
  }
  if (brokers.some((broker) => !broker || broker.State.Status !== "created" || broker.State.StartedAt !== "0001-01-01T00:00:00Z" ||
    broker.State.FinishedAt !== "0001-01-01T00:00:00Z" || broker.RestartCount !== 0)) return false;
  for (const [index, broker] of brokers.entries()) {
    const created = brokerReceipts[index];
    assert.equal(broker.Name, "/" + created.name);
    for (const [key, value] of Object.entries(created.labels)) assert.equal(broker.Config.Labels[key], value);
    for (const key of ["project", "environment", "name", "instance"]) assert.equal(broker.Config.Labels["dev.eden." + key], ledger.Labels["dev.eden." + key]);
    assert.equal(broker.State.Running, false); assert.equal(broker.State.Restarting, false); assert.equal(broker.HostConfig.RestartPolicy.Name, "no");
    assert.ok(broker.Mounts.some((mount) => mount.Type === "volume" && mount.Name === ledger.Name && mount.RW === true && mount.Destination === "/var/lib/eden-sandbox"));
    assert.ok(!events.some((event) => event.event === "checkpoint" && event.when === "after" && event.exit === 0 && event.ref === broker.Id && /^engine:(?:start|container:start):broker$/u.test(event.key)),
      "A successful broker start cannot be treated as never-started cleanup.");
  }
  assert.deepEqual(JSON.parse(await readOnly(ledger.Name)), { version: 1, empty: true }, "An empty-ledger cleanup requires its actual read-only empty check.");
  return true;
}

export const mockAgent = `import { createHash } from "node:crypto";
import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

export default defineAgent({
  experimental: { workflow: { world: "@workflow/world-postgres" } },
  modelContextWindowTokens: 32000,
  model: mockModel(({ lastUserMessage, toolResults, userMessageCount }) => {
    if (!lastUserMessage?.startsWith("eden-proof-exec:")) return "No proof command requested.";
    const id = "eden-proof-" + userMessageCount + "-" + createHash("sha256").update(lastUserMessage).digest("hex");
    const finished = toolResults.find((result) => result.id === id);
    if (finished) return { text: JSON.stringify(finished.output) };
    const command = Buffer.from(lastUserMessage.slice(16), "base64").toString("utf8");
    return { toolCalls: [{ id, name: "bash", input: { command, timeout: 120 } }] };
  }),
});
`;

export async function stageNpmToolchain(root, env) {
  const toolchain = join(root, "toolchain"), offline = join(root, "offline-toolchain");
  await mkdir(toolchain, { mode: 0o700 });
  const install = ["install", "--global", `npm@${npmVersion}`, "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"];
  await checked("npm", [...install, "--prefix", toolchain], { env });
  const executable = join(toolchain, "lib/node_modules/npm/bin/npm-cli.js");
  await checked(process.execPath, [executable, ...install, "--prefix", offline, "--offline"], { env });
  assert.equal(await checked(process.execPath, [join(offline, "lib/node_modules/npm/bin/npm-cli.js"), "--version"], { env }), npmVersion);
  await rm(offline, { recursive: true });
  return executable;
}

export async function stageFixture(root) {
  await mkdir(root, { recursive: false, mode: 0o700 });
  root = await realpath(root);
  const home = join(root, "home"), cache = join(root, "npm-cache"), project = join(root, "source");
  const archives = join(root, "archives"), installed = join(root, "installed");
  for (const directory of [home, cache, archives, installed]) await mkdir(directory, { mode: 0o700 });
  const npmrc = join(root, "npmrc"), globalNpmrc = join(root, "global-npmrc");
  await writeFile(npmrc, "registry=https://registry.npmjs.org/\naudit=false\nfund=false\n", { mode: 0o600 });
  await writeFile(globalNpmrc, "", { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR,
    NPM_CONFIG_CACHE: cache, NPM_CONFIG_USERCONFIG: npmrc, NPM_CONFIG_GLOBALCONFIG: globalNpmrc,
    NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/", EVE_TELEMETRY_DISABLED: "1", EDEN_TELEMETRY: "off",
  };
  const toolchain = await stageNpmToolchain(root, env);
  const npm = (args, cwd = project) => checked(process.execPath, [toolchain, ...args], { cwd, env });
  assert.equal(await npm(["--version"], root), npmVersion);
  await checked(process.execPath, [join(repository, "validation/docker-sandbox/real-build.mjs"), "stage", project], { env });
  for (const file of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) await rm(join(project, file));
  await writeFile(join(project, "agent/agent.ts"), mockAgent);
  await writeFile(join(project, "agent/sandbox/sandbox.ts"), sandboxSource("none"));
  await writeFile(join(project, "agent/subagents/child/sandbox.ts"), sandboxSource("none"));
  const manifest = JSON.parse(await readFile(join(project, "package.json"), "utf8"));
  manifest.packageManager = `npm@${npmVersion}`;
  const provider = JSON.parse(await readFile(join(repository, "packages/sandbox-docker/package.json"), "utf8"));
  const packed = [];
  for (const name of [providerName, "@moinulmoin/eden"]) {
    if (process.platform === "darwin") {
      const disk = await checked("df", ["-k", "/System/Volumes/Data"]);
      assert.ok(Number(disk.trim().split("\n").at(-1).trim().split(/\s+/u)[3]) >= 8 * 1024 * 1024,
        "Stop: the shared Mac has less than 8 GiB free on /System/Volumes/Data.");
    }
    const before = new Set(await readdir(archives));
    await checked("corepack", ["pnpm", "--filter", name, "pack", "--pack-destination", archives], { cwd: repository, env: { PATH: env.PATH, HOME: process.env.HOME } });
    const created = (await readdir(archives)).filter((path) => !before.has(path) && path.endsWith(".tgz"));
    assert.equal(created.length, 1, "Each exact-head package must produce one tarball.");
    packed.push(join(archives, created[0]));
  }
  const [providerTarball, cliTarball] = packed;
  const bytes = await readFile(providerTarball);
  manifest.dependencies[providerName] = `file:${providerTarball}`;
  await writeFile(join(project, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  await npm(["install", "--package-lock-only", "--ignore-scripts"]);
  const fileLock = JSON.parse(await readFile(join(project, "package-lock.json"), "utf8"));
  const rewritten = registryLock(manifest, fileLock, provider.version, bytes);
  await npm(["cache", "add", providerTarball]);
  await writeFile(join(project, "package.json"), JSON.stringify(rewritten.manifest, null, 2) + "\n");
  await writeFile(join(project, "package-lock.json"), JSON.stringify(rewritten.lock, null, 2) + "\n");
  await rm(providerTarball);
  const lockBytes = await readFile(join(project, "package-lock.json"));
  await npm(["ci", "--ignore-scripts", "--os=linux", "--cpu=x64"]);
  await npm(["ci", "--ignore-scripts", "--os=linux", "--cpu=x64", "--offline"]);
  assert.deepEqual(await readFile(join(project, "package-lock.json")), lockBytes, "Offline npm ci must leave the registry-shaped lock unchanged.");
  await writeFile(join(installed, "package.json"), '{"private":true,"type":"module"}\n');
  await npm(["install", "--ignore-scripts", "--save-exact", cliTarball], installed);
  const dist = join(installed, "node_modules/@moinulmoin/eden/dist");
  for (const path of ["eve-docker-command.js", "eve.js", "sandbox-docker/broker.Dockerfile", "sandbox-docker/worker.Dockerfile",
    "sandbox-docker/broker.mjs", "sandbox-docker/offline.mjs", "sandbox-docker/relay.mjs", "sandbox-docker/worker-init.c",
    "docker-sandbox-egress/Dockerfile", "docker-sandbox-egress/proxy.mjs"]) {
    assert.ok((await readFile(join(dist, path))).length > 0, `Installed CLI package is missing ${path}.`);
  }
  const staged = {
    version: 1, root, project, cache, home, npmrc, globalNpmrc, dist, providerVersion: provider.version,
    providerIntegrity: integrity(bytes), providerTarballSha256: sha256(bytes), lockSha256: sha256(lockBytes),
    cliTarballSha256: sha256(await readFile(cliTarball)),
  };
  await writeFile(join(root, "fixture.json"), JSON.stringify(staged) + "\n", { mode: 0o600 });
  return staged;
}

export async function copyFixture(staged, destination, egress = "none") {
  await cp(staged.project, destination, { recursive: true, filter: (path) => !["node_modules", ".eden", ".eve", ".output"].includes(path.split("/").at(-1)) });
  for (const path of ["agent/sandbox/sandbox.ts", "agent/subagents/child/sandbox.ts"]) await writeFile(join(destination, path), sandboxSource(egress));
  return resolve(destination);
}

export function cachedDockerfile(source, staged) {
  const lines = source.split("\n");
  assert.ok(lines.includes("WORKDIR /workspace"));
  assert.ok(source.includes("npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ --omit=dev"));
  assert.ok(!source.includes("eden-validation-npm"));
  const spec = JSON.stringify({ name: providerName, version: staged.providerVersion, resolved: canonicalProvider(staged.providerVersion), integrity: staged.providerIntegrity });
  const lockProbe = `const a=require('node:assert/strict'),f=require('node:fs'),s=${spec},p=JSON.parse(f.readFileSync('package.json')),l=JSON.parse(f.readFileSync('package-lock.json')),e=l.packages['node_modules/'+s.name];a.equal(p.dependencies[s.name],s.version);a.equal(l.packages[''].dependencies[s.name],s.version);a.equal(e.version,s.version);a.equal(e.resolved,s.resolved);a.equal(e.integrity,s.integrity);`;
  const installedProbe = lockProbe + "a.equal(JSON.parse(f.readFileSync('node_modules/'+s.name+'/package.json')).version,s.version);";
  let injected = false;
  const output = [];
  for (const line of lines) {
    output.push(line);
    if (!injected && line === "WORKDIR /workspace") {
      output.push("COPY --from=eden-validation-npm / /root/.npm/", "ENV npm_config_offline=true");
      injected = true;
    }
    if (/^RUN test "\$\(sha256sum package-lock\.json /u.test(line)) output.push("RUN node -e " + quote(installedProbe));
  }
  assert.equal(output.filter((line) => line === "RUN node -e " + quote(installedProbe)).length, 2, "Both original frozen installs must have a package/pin assertion.");
  return output.join("\n");
}

export const fixturePath = (root) => join(resolve(root), "fixture.json");

export function publicSummary(summary, privateValues) {
  const text = JSON.stringify(summary);
  assert.ok(privateValues.filter(Boolean).every((value) => !text.includes(value)), "The public summary contained private transaction evidence.");
  return text;
}

export function markerBytes() {
  for (;;) { const marker = randomBytes(24); if (!marker.includes(10)) return marker; }
}

export function evidenceNeedles({ session, databaseMarker, marker }) {
  return [session, databaseMarker].filter((value) => typeof value === "string" && value.length > 0)
    .flatMap((value) => [value, Buffer.from(value, "utf8").toString("base64"), Buffer.from(value, "utf8").toString("hex")])
    .concat(marker === undefined ? [] : [marker.toString("base64"), marker.toString("hex")]);
}

export async function assertCleanBinaryRecords(root, needles, surface) {
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  const walk = async (directory) => {
    for (const entry of await readdir(directory)) {
      const path = join(directory, entry);
      const stat = await lstat(path);
      if (stat.isDirectory()) await walk(path);
      else if (stat.isFile()) {
        let tail = Buffer.alloc(0);
        for await (const chunk of createReadStream(path)) {
          const block = Buffer.concat([tail, chunk]);
          assert.ok(!needles.some((needle) => block.includes(needle)), `A runtime secret appeared in ${surface}.`);
          tail = overlap > 0 ? block.subarray(-overlap) : Buffer.alloc(0);
        }
      }
    }
  };
  await walk(root);
}

export function canaryCheckpoint(events) {
  const before = events.findIndex((event) => event.event === "checkpoint" && event.when === "after" && /canary-intent\.json/u.test(event.key));
  const after = events.findIndex((event, index) => index > before && event.event === "checkpoint" && event.when === "before" && /canary-proof\.json/u.test(event.key));
  assert.ok(before >= 0 && after > before, "The real canary must be bounded by its durable intent and proof.");
  const points = events.slice(before + 1, after).filter((event) => event.event === "checkpoint" && event.when === "before" && event.key === "engine:exec:canary:service");
  assert.equal(points.length, 1, "Select exactly one execution of the real compiled helper, never the DNS lookup or a fake canary.");
  return { before, point: points[0] };
}

export function canonicalTar(entries) {
  const chunks = [];
  for (const [name, bytes] of entries) {
    assert.ok(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,98}$/u.test(name));
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    for (const [offset, size, value] of [[100, 8, 0o644], [108, 8, 0], [116, 8, 0], [124, 12, bytes.length], [136, 12, 0]]) {
      header.write(value.toString(8).padStart(size - 1, "0") + "\0", offset, size, "ascii");
    }
    header.fill(32, 148, 156); header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii"); header.write("00", 263, 2, "ascii");
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}

export async function installedContext(dist, dockerfile) {
  assert.ok(["worker.Dockerfile", "broker.Dockerfile", "Dockerfile"].includes(dockerfile));
  const context = dockerfile === "Dockerfile" ? "docker-sandbox-egress" : "sandbox-docker";
  const root = join(dist, context);
  assert.equal(await realpath(root), root);
  const files = (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  assert.ok(files.length > 0 && files.length <= 32);
  const entries = [];
  for (const file of files) {
    assert.ok(file.isFile() && (/^[a-z][a-z0-9.-]*\.(?:mjs|c|Dockerfile)$/u.test(file.name) || file.name === "Dockerfile"));
    const path = join(root, file.name), before = await lstat(path, { bigint: true });
    assert.ok(before.isFile() && before.nlink === 1n && await realpath(path) === path);
    const bytes = await readFile(path), after = await lstat(path, { bigint: true });
    assert.ok(["dev", "ino", "size", "mtimeNs", "ctimeNs"].every((key) => before[key] === after[key]));
    assert.ok(bytes.length <= 1024 * 1024);
    entries.push([file.name, bytes]);
  }
  assert.ok(entries.some(([name]) => name === dockerfile));
  assert.ok(entries.reduce((size, [, bytes]) => size + bytes.length, 0) <= 4 * 1024 * 1024);
  const tar = canonicalTar(entries);
  return { tar, digest: sha256(tar), context, dockerfile, files: entries.map(([name, bytes]) => ({ name, digest: sha256(bytes) })) };
}

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, rmSync, statfsSync, utimesSync, writeFileSync,
} from "node:fs";
import { createServer, isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const exec = promisify(execFile);
const cli = resolve(import.meta.dirname, "../dist/index.js");
const fixture = resolve(import.meta.dirname, "../../../validation/eve-compat/latest");
const proxy = resolve(import.meta.dirname, "eve-docker-test-proxy.mjs");
const promotion = resolve(import.meta.dirname, "eve-docker-test-promotion.mjs");
const mount = "/workspace/.eve/sandbox-cache/just-bash/sessions";
const postgres = "postgres:16";
const timeout = 20 * 60_000;
const containerId = /^[a-f0-9]{64}$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;

type Resource = { kind: "container" | "network" | "volume" | "image"; ref: string; label: string; value: string };
type Fault = { kind: "wrong-id" | "wrong-absence-kind" | "wrong-absence-ref" | "cleanup"; ref: string }
  | { kind: "packaging-receipt"; ref?: string; unproved?: true }
  | { kind: "volume-birth" }
  | { kind: "interrupt-create" | "interrupt-preflight" | "interrupt-update" | "interrupt-port-before-container" | "interrupt-port-after-create" | "interrupt-port-after-start" | "env-race" | "health" | "before-promotion" | "after-promotion" | "old-engine" | "changed-engine" | "final-bind" | "isolated-boot" };
type Event = { event: "created"; resource: Resource; role?: string; name: string }
  | { event: "fault"; kind: Fault["kind"] }
  | { event: "packaging-intent-before-create"; name: string }
  | { event: "packaging-command"; verb: "cp" | "rm"; ref: string; name: string }
  | { event: "service-start"; ref: string; name: string }
  | { event: "build"; phase: "started" | "finished"; timestamp: number; exitCode?: number | null }
  | { event: "secret-in-argv" };
type Deployment = {
  status: "deployed"; origin: string; container: { id: string; name: string };
  network: { id: string; name: string }; volume: { name: string; mount: string }; imageId: string;
};
type Result = {
  ok: boolean; command: string; target: string; environment: string; name: string;
  checks: { id: string; status: string }[]; warnings: unknown[];
  candidate?: { generationId: string; sourceDigest: string; outputDigest: string; imageDigest?: string } | null;
  deployment?: Deployment; retainedImages?: { id: string; reason: string }[]; status?: string;
  error?: { code: string; message: string; remediation: string; source: string; diagnostics: { code: string }[] };
};

function requireMatch(value: string, expression: RegExp, message: string): string {
  if (!expression.test(value)) throw new Error(message);
  return value;
}

function dockerPath(): string {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, "docker");
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      continue;
    }
  }
  throw new Error("EDEN_TEST_DOCKER=1 requires Docker on PATH.");
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const labelArgs = (labels: Record<string, string>) => Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);

describe.skipIf(process.env.EDEN_TEST_DOCKER !== "1")("Docker deploy transactions", () => {
  const run = randomBytes(6).toString("hex");
  const label = "dev.eden.test-run";
  const password = randomBytes(24).toString("hex");
  const oldToken = randomBytes(24).toString("hex");
  const newToken = randomBytes(24).toString("hex");
  const secrets = [password, oldToken, newToken];
  const resources: Resource[] = [];
  let root: string;
  let project: string;
  let executable: string;
  let socket: string;
  let engine: string;
  let envBefore: string;
  let envAfter: string;
  let racedEnv: string;
  let unavailableEnv: string;
  let sharedEnv: string;
  let isolationEnv: string;
  let secondEnv: string;
  let planPath: string;
  let journal: string;
  let env: NodeJS.ProcessEnv;
  let cliEnv: NodeJS.ProcessEnv;
  let dbId: string;
  let dbImage: string;
  let cleanupFailed = false;

  function noSecrets(contents: string | Buffer, channel: string) {
    if (secrets.some((secret) => contents.includes(secret))) {
      throw new Error(`A test secret escaped through ${channel}.`);
    }
  }

  async function docker(args: string[], values: NodeJS.ProcessEnv = {}) {
    try {
      const { stdout, stderr } = await exec(executable, ["--host", socket, ...args], {
        env: { ...env, ...values }, timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
      });
      noSecrets(stdout + stderr, "test Docker output");
      return stdout.trim();
    } catch (error: unknown) {
      const stderr = (error as { stderr?: string }).stderr;
      if (stderr !== undefined) noSecrets(stderr, "test Docker stderr");
      throw new Error(`Docker ${args.slice(0, 2).filter((part) => /^[a-z-]+$/u.test(part)).join(" ")} failed.`, {
        cause: stderr?.trim().slice(0, 500) ?? (error instanceof Error ? error.message : undefined),
      });
    }
  }

  async function inspect(kind: Resource["kind"], reference: string, format: string) {
    try {
      return await docker([kind, "inspect", "--format", format, reference]);
    } catch (error) {
      if (error instanceof Error && typeof error.cause === "string" && /no such (?:container|object|volume|network|image)|network .+ not found/iu.test(error.cause)) return undefined;
      throw error;
    }
  }

  function events(): Event[] {
    return journal && existsSync(journal)
      ? readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Event)
      : [];
  }

  function target(name: string) {
    return join(project, ".eden/eve-deploy/providers/docker/targets", `preview-${name}`);
  }
  function current(name: string): string | undefined {
    try {
      return basename(readlinkSync(join(target(name), "CURRENT")));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  function receipt(name: string, generation: string, file: string) {
    return join(target(name), "generations", generation, `${file}.json`);
  }

  function buildCopy(name: string, generation: string) {
    return join(target(name), "generations", generation, "container/snapshot/node_modules");
  }

  function requireMacBuildSpace() {
    if (process.platform !== "darwin") return;
    for (const path of ["/private/var", root]) {
      const disk = statfsSync(path, { bigint: true });
      if (disk.bavail * disk.bsize < 8n * 1024n ** 3n) {
        throw new Error(`Docker test build skipped: ${path} has less than 8 GiB free. Use a TMPDIR with room and free space on the Mac before retrying.`);
      }
    }
  }

  async function invocation(command: "deploy" | "destroy" | "preflight", name: string, options: { envFile?: string; fault?: Fault } = {}) {
    if (command !== "destroy") requireMacBuildSpace();
    const envFile = options.envFile ?? envBefore;
    writeFileSync(planPath, JSON.stringify({ name, fault: options.fault, envFile }), { mode: 0o600 });
    const priorEvents = events().length;
    const promotionFault = options.fault?.kind === "before-promotion" || options.fault?.kind === "after-promotion";
    const args = [...(promotionFault ? ["--import", promotion] : []), cli, command, "--target", "docker", "--project", project, "--env", "preview", "--name", name, "--json",
      ...(command === "destroy" ? [] : ["--env-file", envFile])];
    noSecrets(args.join("\0"), "Eden argv");
    const child = spawn(process.execPath, args, { cwd: project, env: cliEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    let settled = false;
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on("error", reject).on("close", (code, signal) => {
        settled = true;
        resolve({ code, signal });
      });
    });
    const kill = () => {
      if (settled || child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    const timer = setTimeout(kill, timeout - 15_000);
    const crash = options.fault?.kind.startsWith("interrupt-") === true;
    const checkpoint = () => events().slice(priorEvents).some((event) => event.event === "fault" && event.kind === options.fault?.kind);
    try {
      if (crash) {
        while (!settled && !checkpoint()) await Promise.race([done, delay(50)]);
        expect(checkpoint()).toBe(true);
        kill();
      }
      const exit = await done;
      const observed = events().slice(priorEvents);
      const builds = observed.filter((event) => event.event === "build");
      noSecrets(stdout + stderr, "Eden output");
      expect(observed.some(({ event }) => event === "secret-in-argv")).toBe(false);
      if (options.fault !== undefined) expect(checkpoint(), `Fault checkpoint: ${options.fault.kind}`).toBe(true);
      return { ...exit, stdout, stderr, builds };
    } finally {
      clearTimeout(timer);
      kill();
      await done.catch(() => undefined);
    }
  }

  async function eden(command: "deploy" | "destroy" | "preflight", name: string, options?: Parameters<typeof invocation>[2]) {
    const { code, signal, stdout, stderr, builds } = await invocation(command, name, options);
    expect(signal, `Docker builds: ${JSON.stringify(builds)}\n${stderr}`).toBeNull();
    let result: Result;
    try {
      result = JSON.parse(stdout) as Result;
    } catch {
      throw new Error(`Expected one Docker JSON object for ${command}: ${stdout}\n${stderr}`);
    }
    expect(result).toMatchObject({ command: `eden ${command}`, target: "docker", environment: "preview", name });
    expect(result.checks).toBeInstanceOf(Array);
    expect(result.warnings).toBeInstanceOf(Array);
    expect(code).toBe(result.ok ? 0 : 1);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        code: expect.stringMatching(/^[A-Z0-9_-]+$/u),
        message: expect.stringMatching(/\S/u),
        remediation: expect.stringMatching(/\S/u),
        source: expect.stringMatching(/\S/u),
        diagnostics: expect.any(Array),
      });
    }
    return result;
  }

  function refused(result: Result, code: string) {
    expect(result, result.error?.message).toMatchObject({ ok: false, error: { code } });
    expect(result.deployment).toBeUndefined();
  }

  function promoted(result: Result, first = false) {
    expect(result.deployment).toMatchObject({
      status: "deployed", origin: expect.stringMatching(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/u),
      container: { id: expect.stringMatching(containerId), name: expect.stringMatching(/\S/u) },
      volume: { name: expect.stringMatching(/\S/u), mount }, network: { id: expect.stringMatching(containerId), name: expect.stringMatching(/\S/u) },
      imageId: expect.stringMatching(imageId),
    });
    expect(result.candidate).toMatchObject({ generationId: expect.stringMatching(/\S/u),
      sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/u), outputDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(result.retainedImages).toBeInstanceOf(Array);
    const generation = result.candidate!.generationId;
    expect(current(result.name)).toBe(generation);
    for (const file of ["intent", "container", "binding", "deployed", ...(first ? ["volume", "network"] : [])]) {
      expect(existsSync(receipt(result.name, generation, file)), file).toBe(true);
    }
    return result.deployment!;
  }

  async function health(origin: string) {
    const response = await fetch(`${origin}/eve/v1/health`, { signal: AbortSignal.timeout(5_000) });
    expect(response.status).toBe(200);
    const body = await response.text();
    noSecrets(body, "health response");
    expect(JSON.parse(body)).toMatchObject({ ok: true, status: "ready" });
  }

  async function admit(origin: string, accepted: string, rejected?: string) {
    const call = (token?: string) => fetch(`${origin}/eve/v1/session`, {
      method: "POST", headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect((await call()).status).toBe(401);
    if (rejected !== undefined) expect((await call(rejected)).status).toBe(401);
    const response = await call(accepted);
    expect(response.status).toBe(202);
    const body = await response.text();
    noSecrets(body, "session response");
    expect(JSON.parse(body)).toMatchObject({ sessionId: expect.stringMatching(/^wrun_/u) });
  }

  async function container(name: string, args: string[], values?: NodeJS.ProcessEnv, command: string[] = []) {
    const id = requireMatch(await docker(["create", "--name", name, "--label", `${label}=${run}`, ...args, dbImage, ...command], values),
      containerId, "Docker did not return a test-owned container ID.");
    resources.push({ kind: "container", ref: id, label, value: run });
    return id;
  }

  async function remove(resource: Resource) {
    try {
      expect(await docker(["info", "--format", "{{.ID}}"])).toBe(engine);
      const { kind, ref, label, value } = resource;
      const identity = kind === "volume" ? ".Name" : ".Id";
      const labels = kind === "container" || kind === "image" ? ".Config.Labels" : ".Labels";
      const exact = async () => {
        const observed = await inspect(kind, ref,
          `[{{json ${identity}}},{{json ${labels}}}${kind === "container" ? ",{{json .State.Running}},{{json .State.Paused}}" : ""}]`);
        if (observed === undefined) return undefined;
        const [id, fields, running, paused]: [string, Record<string, string>, boolean?, boolean?] = JSON.parse(observed);
        if (id !== ref || fields?.[label] !== value) throw new Error(`Refused test cleanup for unverified ${kind} ${ref}.`);
        return { running, paused };
      };
      const observed = await exact();
      if (observed === undefined) return;
      if (kind === "container" && (observed.running !== false || observed.paused !== false)) {
        if (observed.paused === true) await docker(["unpause", ref]);
        if (observed.running === true) await docker(["stop", "--time", "10", ref]);
        const stopped = await exact();
        if (stopped === undefined) return;
        if (stopped.running !== false || stopped.paused !== false) {
          throw new Error(`Refused test cleanup for container ${ref} without exact stopped-state proof.`);
        }
      }
      if (kind === "image") {
        const metadata = await inspect(kind, ref, "[{{json .RepoTags}},{{json .RepoDigests}}]");
        if (metadata === undefined) return;
        if ((JSON.parse(metadata) as (unknown[] | null)[]).some((entries) => entries?.length)) {
          throw new Error(`Preserved test image ${ref} because it now has a tag or repository digest.`);
        }
        const consumers = await docker(["ps", "--all", "--filter", `ancestor=${ref}`, "--format", "{{.ID}}"]);
        if (consumers !== "") throw new Error(`Preserved test image ${ref} because Docker reports a consumer.`);
      }
      await docker([kind, "rm", ...(kind === "image" ? ["--no-prune"] : []), ref]);
      expect(await inspect(kind, ref, `{{${identity}}}`)).toBeUndefined();
      expect(await docker(["info", "--format", "{{.ID}}"])).toBe(engine);
    } catch (error) {
      cleanupFailed = true;
      throw error;
    }
  }

  async function dispose(name?: string) {
    const owned = events().flatMap((event) =>
      event.event === "created" && (name === undefined || event.name === name) ? [event.resource] : []);
    if (name === undefined) owned.push(...resources);
    const failures = [];
    for (const kind of ["container", "network", "volume", "image"] as const) {
      for (const resource of owned.filter((value) => value.kind === kind).reverse()) {
        try {
          await remove(resource);
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "Exact Docker test cleanup did not complete.");
  }

  function serviceCreated(name: string) {
    return events().flatMap((event) => event.event === "created" && event.role === "service" && event.name === name
      ? [event.resource.ref] : []);
  }

  function probeResources(name: string) {
    return events().flatMap((event) => event.event === "created" && event.role === "probe" && event.name === name
      ? [event.resource] : []);
  }

  function reservation(name: string): Resource {
    const created = events().reverse().find((event) => event.event === "created" && event.role === "reservation" && event.name === name);
    if (created?.event !== "created") throw new Error("The interrupted operation did not create a Docker reservation.");
    return created.resource;
  }

  function localLock(name: string): string {
    return join(dirname(dirname(target(name))), "locks", `preview-${name}.lock`);
  }

  function latestIntent(name: string, predicate: (generation: string) => boolean = () => true) {
    const generations = join(target(name), "generations");
    const candidates = readdirSync(generations).filter((generation) =>
      predicate(generation) && existsSync(receipt(name, generation, "intent")));
    expect(candidates).toHaveLength(1);
    return candidates[0]!;
  }

  async function postgresStillRunning() {
    expect(await inspect("container", dbId, "{{.State.Running}}")).toBe("true");
    expect(await docker(["exec", dbId, "pg_isready", "-h", "127.0.0.1", "-U", "eden"])).toContain("accepting connections");
  }

  async function verifyRuntime(value: Deployment, name: string, generation: string) {
    const common = {
      "dev.eden.manager": "eden", "dev.eden.schema": "1", "dev.eden.provider": "docker",
      "dev.eden.environment": "preview", "dev.eden.name": name,
      "dev.eden.project": expect.stringMatching(/^[a-f0-9]{64}$/u),
      "dev.eden.instance": expect.stringMatching(/^[a-f0-9]{32}$/u),
    };
    const service = await inspect("container", value.container.id,
      "[{{json .Image}},{{json .Config.Labels}},{{json .HostConfig.RestartPolicy.Name}},{{json .Config.StopTimeout}},{{json .Mounts}},{{json .NetworkSettings.Networks}}]");
    expect(JSON.parse(service ?? "null")).toEqual([
      value.imageId,
      expect.objectContaining({ ...common, "dev.eden.role": "service", "dev.eden.generation": generation,
        "dev.eden.release": expect.stringMatching(/^[a-f0-9]{32}$/u) }),
      "unless-stopped",
      30,
      [expect.objectContaining({ Type: "volume", Name: value.volume.name, Destination: mount })],
      { [value.network.name]: expect.objectContaining({ NetworkID: value.network.id }) },
    ]);
    expect(await docker(["port", value.container.id, "8080/tcp"])).toBe(new URL(value.origin).host);
    const volume = await inspect("volume", value.volume.name, "{{json .Labels}}");
    expect(JSON.parse(volume ?? "null")).toMatchObject({
      ...common, "dev.eden.role": "sessions", "dev.eden.birth": expect.stringMatching(/^[a-f0-9]{32}$/u),
    });
    const network = await inspect("network", value.network.id, "{{json .Labels}}");
    expect(JSON.parse(network ?? "null")).toMatchObject({ ...common, "dev.eden.role": "network" });
  }

  beforeAll(async () => {
    accessSync(cli, constants.R_OK);
    executable = dockerPath();
    root = realpathSync(mkdtempSync(join(tmpdir(), "eden-docker-test-")));
    project = join(root, "project");
    const tmp = join(root, "tmp");
    const bin = join(root, "bin");
    for (const path of [project, tmp, bin]) mkdirSync(path, { mode: 0o700 });
    for (const entry of [".gitignore", "agent", "evals", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"]) {
      cpSync(join(fixture, entry), join(project, entry), { recursive: true });
    }
    env = {
      HOME: process.env.HOME, TMPDIR: tmp, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
      DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    };
    const selectedEnv = { ...env, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT };
    const context = async (args: string[]) => (await exec(executable, args, { env: selectedEnv, timeout: 10_000 })).stdout.trim();
    const host = (!selectedEnv.DOCKER_CONTEXT && process.env.DOCKER_HOST) || await context([
      "context", "inspect", "--format", '{{ (index .Endpoints "docker").Host }}', await context(["context", "show"]),
    ]);
    if (!host.startsWith("unix:///")) throw new Error("Docker transaction tests require a local Unix socket.");
    const local = realpathSync(host.slice("unix://".length));
    if (!lstatSync(local).isSocket()) throw new Error("The selected Docker host is not a Unix socket.");
    socket = `unix://${local}`;
    const info = await docker(["info", "--format", "{{.OSType}} {{.ID}}"]);
    expect(info).toMatch(/^linux [a-zA-Z0-9:_-]{8,128}$/u);
    engine = info.slice("linux ".length);
    cliEnv = { ...env, DOCKER_HOST: socket, PATH: `${bin}${delimiter}${env.PATH}`, EDEN_TELEMETRY: "off" };
    journal = join(root, "docker-journal.jsonl");
    writeFileSync(journal, "", { mode: 0o600 });
    planPath = join(root, "plan.json");
    envBefore = join(root, "before.env");
    envAfter = join(root, "after.env");
    racedEnv = join(root, "raced.env");
    unavailableEnv = join(root, "unavailable.env");
    sharedEnv = join(root, "shared.env");
    isolationEnv = join(root, "isolated.env");
    const proxyConfig = join(root, "docker-config");
    mkdirSync(proxyConfig, { mode: 0o700 });
    writeFileSync(join(proxyConfig, "config.json"), JSON.stringify({
      proxies: { default: { httpProxy: "http://127.0.0.1:9", httpsProxy: "http://127.0.0.1:9" } },
    }), { mode: 0o600 });
    const configPath = join(root, "proxy.json");
    writeFileSync(configPath, JSON.stringify({ executable, socket, journal, planPath, envBefore, envAfter, racedEnv, proxyConfig }), { mode: 0o600 });
    cliEnv.EDEN_TEST_DOCKER_PROXY = configPath;
    writeFileSync(join(bin, "docker"), `#!/bin/sh\nexec ${[process.execPath, proxy, configPath].map(quote).join(" ")} "$@"\n`, { mode: 0o700 });

    const gateway = await docker(["network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", "bridge"]);
    expect(isIPv4(gateway)).toBe(true);
    const bind = process.platform === "darwin" ? "127.0.0.1" : gateway;
    if (await inspect("image", postgres, "{{.Id}}") === undefined) {
      requireMacBuildSpace();
      await docker(["image", "pull", postgres]);
    }
    dbImage = requireMatch((await inspect("image", postgres, "{{.Id}}")) ?? "", imageId, "Postgres image is not available by ID.");
    dbId = await container(`eden-test-postgres-${run}`, [
      "--network", "bridge", "--publish", `${bind}::5432`,
      "--mount", "type=tmpfs,target=/var/lib/postgresql/data",
      "--env", "POSTGRES_USER=eden", "--env", "POSTGRES_DB=eden", "--env", "POSTGRES_PASSWORD",
    ], { POSTGRES_PASSWORD: password });
    await docker(["start", dbId]);
    const deadline = performance.now() + 30_000;
    while (!(await docker(["exec", dbId, "pg_isready", "-h", "127.0.0.1", "-U", "eden"]).catch(() => "")).includes("accepting connections")) {
      if (performance.now() >= deadline) throw new Error("The disposable target database did not become ready.");
      await delay(250);
    }
    const binding = await docker(["port", dbId, "5432/tcp"]);
    const port = binding.slice(bind.length + 1);
    expect(binding).toBe(`${bind}:${requireMatch(port, /^[1-9][0-9]*$/u, "Postgres publish did not return a private port.")}`);
    const postgresURL = `postgres://eden:${password}@host.docker.internal:${port}/eden`;
    for (const [file, token] of [[envBefore, oldToken], [envAfter, newToken]] as const) {
      writeFileSync(file, `WORKFLOW_POSTGRES_URL=${postgresURL}\nEVE_COMPAT_AUTH_TOKEN=${token}\nAPP_CHECK_VALUE=deployed\n`, { mode: 0o600 });
    }
    writeFileSync(unavailableEnv, `WORKFLOW_POSTGRES_URL=${postgresURL}_absent\nEVE_COMPAT_AUTH_TOKEN=${newToken}\n`, { mode: 0o600 });
    const sameDatabase = new URL(postgresURL);
    sameDatabase.username = "another_fixture_user";
    sameDatabase.pathname = "/%65den";
    sameDatabase.searchParams.set("application_name", "alternate");
    writeFileSync(sharedEnv, `WORKFLOW_POSTGRES_URL=${sameDatabase.href}\nEVE_COMPAT_AUTH_TOKEN=${newToken}\n`, { mode: 0o600 });
    writeFileSync(isolationEnv, `WORKFLOW_POSTGRES_URL=${postgresURL}\nDATABASE_URL=${postgresURL}\nEVE_COMPAT_AUTH_TOKEN=${oldToken}\n`, { mode: 0o600 });
    await docker(["exec", dbId, "createdb", "-U", "eden", "eden_second"]);
    secondEnv = join(root, "second.env");
    writeFileSync(secondEnv, `WORKFLOW_POSTGRES_URL=${postgresURL.replace(/\/eden$/u, "/eden_second")}\nEVE_COMPAT_AUTH_TOKEN=${oldToken}\nAPP_CHECK_VALUE=deployed\n`, { mode: 0o600 });
  }, 4 * 60_000);

  afterAll(async () => {
    if (root === undefined) return;
    const failures: unknown[] = [];
    try {
      if (socket !== undefined && engine !== undefined) await dispose();
    } catch (error) {
      cleanupFailed = true;
      failures.push(error);
    }
    try {
      for (const path of readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (!path.isFile()) continue;
        const file = join(path.parentPath, path.name);
        if (![envBefore, envAfter, racedEnv, unavailableEnv, sharedEnv, isolationEnv, secondEnv].includes(file)) noSecrets(readFileSync(file), "private test files");
      }
    } catch (error) {
      failures.push(error);
    }
    if (cleanupFailed) throw new AggregateError(failures, `Exact cleanup was unverified; private Docker test evidence is preserved at ${root}.`);
    rmSync(root, { recursive: true, force: true });
    if (failures.length > 0) throw new AggregateError(failures, "Docker test artifact validation failed.");
  }, 3 * 60_000);

  test("creates, refuses disputed ownership, updates at the same origin, and destroys twice", async ({ onTestFinished }) => {
    const name = `lifecycle-${run}`;
    onTestFinished(() => dispose(name));
    refused(await eden("preflight", name, { fault: { kind: "old-engine" } }), "EVE_DOCKER_DAEMON_UNAVAILABLE");
    expect(serviceCreated(name)).toEqual([]);
    const first = await eden("deploy", name, { fault: { kind: "after-promotion" } });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const original = promoted(first, true);
    const generation = first.candidate!.generationId;
    expect(existsSync(buildCopy(name, generation))).toBe(false);
    await verifyRuntime(original, name, generation);
    await health(original.origin);
    await admit(original.origin, oldToken, newToken);
    const other = `other-${run}`;
    const shared = await eden("deploy", other, { envFile: sharedEnv });
    refused(shared, "EVE_DOCKER_DATABASE_SHARED");
    expect(shared.error?.remediation).toBe("Give this target its own database, or destroy the other target first.");
    expect(existsSync(join(target(other), "preparations"))).toBe(false);
    expect(serviceCreated(other)).toEqual([]);
    expect(current(name)).toBe(generation);
    expect(await inspect("container", original.container.id, "{{.State.Running}}")).toBe("true");
    await docker(["stop", original.container.id]);
    await docker(["start", original.container.id]);
    expect(await docker(["port", original.container.id, "8080/tcp"])).toBe(new URL(original.origin).host);
    await expect.poll(async () => (await fetch(`${original.origin}/eve/v1/health`, {
      signal: AbortSignal.timeout(1_000),
    }).catch(() => undefined))?.ok, { timeout: 30_000, interval: 500 }).toBe(true);
    await docker(["exec", original.container.id, "sh", "-c", `printf fixture > '${mount}/eden-test-sentinel'`]);
    const originalBirth = await inspect("volume", original.volume.name, '{{index .Labels "dev.eden.birth"}}');
    expect(originalBirth).toMatch(/^[a-f0-9]{32}$/u);
    const intent = receipt(name, generation, "intent");
    const originalIntent = readFileSync(intent, "utf8");
    expect(JSON.parse(originalIntent)).toMatchObject({ engineId: engine, runtimeVariableNames: expect.arrayContaining([
      "EVE_COMPAT_AUTH_TOKEN", "WORKFLOW_POSTGRES_URL",
    ]) });

    try {
      writeFileSync(intent, JSON.stringify({ ...JSON.parse(originalIntent), engineId: "wrong-test-engine" }));
      refused(await eden("destroy", name), "EVE_DOCKER_ENGINE_MISMATCH");
    } finally {
      writeFileSync(intent, originalIntent);
    }
    refused(await eden("destroy", name, { fault: { kind: "wrong-id", ref: original.container.name } }), "EVE_DOCKER_OWNERSHIP_UNPROVEN");
    expect(await inspect("container", original.container.id, "{{.State.Running}}")).toBe("true");

    const foreignName = `eden-test-foreign-${run}`;
    expect(await inspect("volume", foreignName, "{{.Name}}")).toBeUndefined();
    expect(await docker(["volume", "create", ...labelArgs({
      [label]: run, "dev.eden.provider": "docker", "dev.eden.environment": "preview",
      "dev.eden.name": name, "dev.eden.role": "sessions",
    }), foreignName])).toBe(foreignName);
    const foreign: Resource = { kind: "volume", ref: foreignName, label, value: run };
    resources.push(foreign);
    refused(await eden("destroy", name), "EVE_DOCKER_OWNERSHIP_UNPROVEN");
    expect(await inspect("volume", foreignName, "{{.Name}}")).toBe(foreignName);
    await remove(foreign);

    const consumer = await container(`eden-test-consumer-${run}`, [
      "--network", "none", "--entrypoint", "/bin/false", "--mount", `type=volume,src=${original.volume.name},dst=/test,readonly`,
      "--mount", "type=tmpfs,target=/var/lib/postgresql/data",
    ]);
    try {
      refused(await eden("destroy", name), "EVE_DOCKER_OWNERSHIP_UNPROVEN");
      expect(await inspect("container", consumer, "{{.Id}}")).toBe(consumer);
      expect(await inspect("volume", original.volume.name, "{{.Name}}")).toBe(original.volume.name);
    } finally {
      await remove({ kind: "container", ref: consumer, label, value: run });
    }
    expect(current(name)).toBe(generation);
    expect(serviceCreated(name)).toEqual([original.container.id]);
    await health(original.origin);

    refused(await eden("deploy", name, { envFile: unavailableEnv }), "EVE_DOCKER_POSTGRES_UNAVAILABLE");
    expect(current(name)).toBe(generation);
    expect(serviceCreated(name)).toEqual([original.container.id]);
    await health(original.origin);

    refused(await eden("deploy", name, { envFile: envAfter, fault: { kind: "before-promotion" } }), "EVE_DEPLOY_PROMOTION_FAILED");
    const [, unpromotedId] = serviceCreated(name);
    expect(unpromotedId).toMatch(containerId);
    expect(await inspect("container", unpromotedId!, "{{.Id}}")).toBeUndefined();
    expect(current(name)).toBe(generation);
    expect(await inspect("container", original.container.id, "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}")).toBe("false no");
    expect(await inspect("volume", original.volume.name, "{{.Name}}")).toBe(original.volume.name);

    refused(await eden("deploy", name, { envFile: envAfter, fault: { kind: "final-bind" } }), "EVE_DOCKER_PORT_UNAVAILABLE");
    const [, , collidedId] = serviceCreated(name);
    expect(collidedId).toMatch(containerId);
    expect(await inspect("container", collidedId!, "{{.Id}}")).toBeUndefined();
    expect(current(name)).toBe(generation);
    expect(await inspect("container", original.container.id, "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}")).toBe("false no");
    expect(await inspect("volume", original.volume.name, "{{.Name}}")).toBe(original.volume.name);

    const update = await eden("deploy", name, { envFile: envAfter });
    expect(update.ok, JSON.stringify(update)).toBe(true);
    const second = promoted(update);
    await verifyRuntime(second, name, update.candidate!.generationId);
    expect(second).toMatchObject({ origin: original.origin, volume: original.volume, network: original.network });
    expect(second.container.id).not.toBe(original.container.id);
    expect(await inspect("container", original.container.id, "{{.Id}}")).toBeUndefined();
    expect(await inspect("volume", second.volume.name, '{{index .Labels "dev.eden.birth"}}')).toBe(originalBirth);
    expect(await docker(["exec", second.container.id, "cat", `${mount}/eden-test-sentinel`])).toBe("fixture");
    await health(second.origin);
    await admit(second.origin, newToken, oldToken);

    await docker(["stop", second.container.id]);
    const blocker = createServer((connection) => connection.destroy());
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(Number(new URL(second.origin).port), "127.0.0.1", resolve);
    });
    try {
      const collision = await eden("preflight", name, { envFile: envAfter });
      refused(collision, "EVE_DOCKER_PORT_UNAVAILABLE");
      expect(collision.checks).toContainEqual(expect.objectContaining({ id: "DOCKER-PORT", status: "failed" }));
      expect(current(name)).toBe(update.candidate!.generationId);
      expect(serviceCreated(name)).toEqual([original.container.id, unpromotedId, collidedId, second.container.id]);
    } finally {
      await new Promise<void>((resolve, reject) => blocker.close((error) => error ? reject(error) : resolve()));
    }
    await docker(["start", second.container.id]);
    await expect.poll(async () => (await fetch(`${second.origin}/eve/v1/health`, {
      signal: AbortSignal.timeout(1_000),
    }).catch(() => undefined))?.ok, { timeout: 30_000, interval: 500 }).toBe(true);

    const cleanup = await eden("deploy", name, { envFile: envAfter, fault: { kind: "cleanup", ref: second.container.id } });
    expect(cleanup).toMatchObject({ ok: false, error: { code: "CLEANUP_UNVERIFIED" } });
    const replacement = promoted(cleanup);
    expect(replacement).toMatchObject({ origin: second.origin, volume: second.volume, network: second.network });
    expect(replacement.container.id).not.toBe(second.container.id);
    expect(await inspect("container", second.container.id, "{{.State.Running}}")).toBe("false");
    await health(replacement.origin);
    await admit(replacement.origin, newToken);
    expect(readFileSync(intent, "utf8")).toBe(originalIntent);

    for (const kind of ["wrong-absence-kind", "wrong-absence-ref"] as const) {
      const uncertain = await eden("destroy", name, { fault: { kind, ref: replacement.container.id } });
      refused(uncertain, "DEPLOY_INDETERMINATE");
      expect(uncertain.error?.remediation).toContain(".eden/eve-deploy/providers/docker/");
      expect(current(name)).toBe(cleanup.candidate!.generationId);
      expect(await inspect("volume", replacement.volume.name, "{{.Name}}")).toBe(replacement.volume.name);
    }
    // What an earlier Eden left: a tested preflight is cleaned once it is an hour old, an untested one is not.
    const leftovers = [true, false].map((tested) => {
      const left = `preflight-${randomUUID()}`;
      mkdirSync(buildCopy(name, left), { recursive: true });
      const manifest = join(target(name), "generations", left, "runtime-image-manifest.json");
      if (tested) {
        writeFileSync(manifest, "{}");
        utimesSync(manifest, new Date(0), new Date(0));
      }
      return buildCopy(name, left);
    });
    expect(await eden("destroy", name)).toMatchObject({ ok: true, status: "destroyed", retainedImages: expect.any(Array) });
    expect(current(name)).toBeUndefined();
    expect(leftovers.map((path) => existsSync(path))).toEqual([false, true]);
    expect(existsSync(buildCopy(name, cleanup.candidate!.generationId))).toBe(false);
    for (const value of [second, replacement]) {
      expect(await inspect("container", value.container.id, "{{.Id}}")).toBeUndefined();
      expect(await inspect("container", value.container.name, "{{.Id}}")).toBeUndefined();
    }
    expect(await inspect("volume", replacement.volume.name, "{{.Name}}")).toBeUndefined();
    expect(await inspect("network", replacement.network.id, "{{.Id}}")).toBeUndefined();
    expect(existsSync(receipt(name, cleanup.candidate!.generationId, "destroyed"))).toBe(true);
    expect(readFileSync(intent, "utf8")).toBe(originalIntent);
    await expect(fetch(`${replacement.origin}/eve/v1/health`, { signal: AbortSignal.timeout(2_000) })).rejects.toThrow();
    expect(await eden("destroy", name)).toMatchObject({ ok: true, status: "absent", retainedImages: expect.any(Array) });
    await postgresStillRunning();
  }, 7 * timeout);

  test("boots the project without giving DATABASE_URL a route to the real Postgres database", async () => {
    const name = `isolation-${run}`;
    const swapped = await invocation("preflight", `changed-engine-${run}`, { fault: { kind: "changed-engine" } });
    expect(swapped.code).toBe(1);
    expect(JSON.parse(swapped.stdout).error.code).toBe("EVE_DOCKER_ENGINE_MISMATCH");
    expect(swapped.builds).toEqual([]);
    const instrumentation = join(project, "agent", "instrumentation");
    mkdirSync(instrumentation);
    try {
      writeFileSync(join(instrumentation, "probe.ts"), `
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { defineInstrumentation } from "eve/instrumentation";

export default defineInstrumentation({
  events: {},
  async setup() {
    if (Object.keys(process.env).some(name => /_proxy$/i.test(name) && process.env[name])) {
      throw new Error("Docker client proxy configuration reached the disposable Eve process.");
    }
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("The real database alias was not supplied to the isolation test.");
    const { Client } = createRequire(import.meta.url)("pg");
    const client = new Client({ connectionString, connectionTimeoutMillis: 2_000, query_timeout: 2_000 });
    let connected = false;
    try {
      await client.connect();
      connected = true;
      await client.query("SELECT 1");
    } catch {
      if (connected) throw new Error("Disposable Eve boot could connect to the real database.");
    } finally {
      await client.end().catch(() => {});
    }
    if (connected) throw new Error("Disposable Eve boot could connect to the real database.");
    await writeFile("/tmp/eden-test-real-db-unreachable", "blocked");
  },
});
`);
      const result = await eden("preflight", name, { envFile: isolationEnv, fault: { kind: "isolated-boot" } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.deployment).toBeUndefined();
      expect(current(name)).toBeUndefined();
      expect(serviceCreated(name)).toEqual([]);
      await postgresStillRunning();
    } finally {
      rmSync(instrumentation, { recursive: true });
      await dispose(name);
    }
  }, timeout);

  test("rejects unproved Docker packaging receipts without copying or deleting a foreign container", async () => {
    for (const kind of ["foreign", "short", "unproved"] as const) {
      const name = `packaging-${kind}-${run}`;
      try {
        const failed = await eden("preflight", name, {
          fault: { kind: "packaging-receipt", ...(kind === "foreign" ? { ref: dbId } : {}),
            ...(kind === "unproved" ? { unproved: true } : {}) },
        });
        refused(failed, kind === "unproved" ? "CLEANUP_UNVERIFIED" : "EVE_BUILD_FAILED");
        if (kind === "unproved") expect(failed.error?.remediation).toContain("packaging-container-intent.json");
        expect(failed.candidate).toBeNull();
        expect(serviceCreated(name)).toEqual([]);
        expect(current(name)).toBeUndefined();
        const owned = events().find((entry) => entry.event === "created" && entry.name === name && entry.role === "packaging");
        if (owned?.event !== "created") throw new Error("The test did not create a packaging container.");
        const scoped = events().filter((entry) => "name" in entry && entry.name === name);
        expect(scoped).toContainEqual({ event: "packaging-intent-before-create", name });
        expect(scoped.filter(({ event }) => event === "packaging-command")).toEqual(kind === "unproved" ? [] : [
          { event: "packaging-command", verb: "rm", ref: owned.resource.ref, name },
        ]);
        const preparations = join(target(name), "preparations");
        const [attempt] = readdirSync(preparations);
        const evidence = join(preparations, attempt!);
        const planned = JSON.parse(readFileSync(join(evidence, "packaging-container-intent.json"), "utf8"));
        expect(planned).toMatchObject({
          engineId: engine, status: "intent", name: expect.stringMatching(/^eden-eve-packaging-[a-f0-9-]{36}$/u),
          imageId: expect.stringMatching(imageId), labels: { [owned.resource.label]: owned.resource.value },
        });
        const removed = join(evidence, "packaging-container-removed.json");
        if (kind === "unproved") {
          expect(existsSync(removed)).toBe(false);
          expect(await inspect("container", owned.resource.ref, "{{.State.Status}}")).toBe("created");
        } else {
          expect(JSON.parse(readFileSync(removed, "utf8"))).toEqual({ ...planned, status: "removed", id: owned.resource.ref });
          expect(await inspect("container", owned.resource.ref, "{{.Id}}")).toBeUndefined();
        }
        await postgresStillRunning();
      } finally {
        await dispose(name);
      }
    }
  }, 2 * timeout);

  test("refuses to start a replacement when the volume birth changes after service create", async () => {
    const name = `volume-birth-${run}`;
    try {
      const first = await eden("deploy", name);
      expect(first.ok, JSON.stringify(first)).toBe(true);
      const generation = first.candidate!.generationId;
      const original = promoted(first);
      await health(original.origin);
      const birth = await inspect("volume", original.volume.name, '{{index .Labels "dev.eden.birth"}}');
      expect(birth).toMatch(/^[a-f0-9]{32}$/u);
      const failed = await eden("deploy", name, { fault: { kind: "volume-birth" } });
      refused(failed, "EVE_DOCKER_OWNERSHIP_UNPROVEN");
      expect(failed.deployment).toBeUndefined();
      const created = serviceCreated(name);
      expect(created).toHaveLength(2);
      const replacement = created[1]!;
      expect(await inspect("container", replacement, "{{.State.Status}}")).toBe("created");
      expect(events().some((entry) => entry.event === "service-start" && entry.ref === replacement)).toBe(false);
      expect(current(name)).toBe(generation);
      expect(await inspect("volume", original.volume.name, '{{index .Labels "dev.eden.birth"}}')).toBe(birth);
      expect(await eden("destroy", name)).toMatchObject({ ok: true, status: "destroyed" });
    } finally {
      await dispose(name);
    }
  }, 2 * timeout);

  test("does not promote with a changed environment file or failed readiness", async () => {
    const race = `env-race-${run}`;
    writeFileSync(racedEnv, readFileSync(envBefore), { mode: 0o600 });
    try {
      refused(await eden("preflight", race, { envFile: racedEnv, fault: { kind: "env-race" } }), "SOURCE_RACE");
      expect(readFileSync(racedEnv).equals(readFileSync(envAfter))).toBe(true);
      expect(readFileSync(envBefore).equals(readFileSync(envAfter))).toBe(false);
      expect(current(race)).toBeUndefined();
      expect(serviceCreated(race)).toEqual([]);
    } finally {
      await dispose(race);
    }

    const name = `health-${run}`;
    try {
      const failed = await eden("deploy", name, { fault: { kind: "health" } });
      refused(failed, "EVE_HEALTH_FAILED");
      expect(current(name)).toBeUndefined();
      const id = serviceCreated(name)[0]!;
      expect(id).toMatch(containerId);
      expect(await inspect("container", id, "{{.State.Running}}")).toBe("false");
      const generation = latestIntent(name);
      expect(existsSync(receipt(name, generation, "binding"))).toBe(true);
      expect(existsSync(receipt(name, generation, "deployed"))).toBe(false);
      expect(await eden("destroy", name)).toMatchObject({ ok: true, status: "destroyed" });
      expect(await inspect("container", id, "{{.Id}}")).toBeUndefined();
    } finally {
      await dispose(name);
    }

  }, 2 * timeout);

  test("finishes a deploy killed after the service create, on the same volume", async () => {
    const probing = `crash-preflight-${run}`;
    try {
      expect(await invocation("preflight", probing, { fault: { kind: "interrupt-preflight" } })).toMatchObject({
        signal: "SIGKILL", stdout: "",
      });
      const preparations = join(target(probing), "preparations");
      const [attempt] = readdirSync(preparations);
      expect(attempt).toMatch(/^[a-f0-9]{32}$/u);
      const journalRoot = join(preparations, attempt!);
      const intent = JSON.parse(readFileSync(join(journalRoot, "probe-postgres-sidecar-intent.json"), "utf8"));
      expect(intent).toMatchObject({ engineId: engine, role: "postgres-sidecar", networkId: expect.stringMatching(containerId) });
      expect(existsSync(join(journalRoot, "probe-postgres-sidecar-created.json"))).toBe(false);
      expect(await inspect("container", intent.name, "{{.State.Running}}")).toBe("false");
      expect(current(probing)).toBeUndefined();
      expect(serviceCreated(probing)).toEqual([]);
    } finally {
      await dispose(probing);
    }

    const name = `crash-create-${run}`;
    try {
      expect(await invocation("deploy", name, { fault: { kind: "interrupt-create" } })).toMatchObject({
        signal: "SIGKILL", stdout: "",
      });
      const generation = latestIntent(name);
      const intent = readFileSync(receipt(name, generation, "intent"), "utf8");
      const [id] = serviceCreated(name);
      const reserved = reservation(name);
      expect(id).toMatch(containerId);
      expect(await inspect("container", id!, "{{.State.Running}}")).toBe("false");
      expect(await inspect("container", reserved.ref, "{{.Id}}")).toBe(reserved.ref);
      expect(existsSync(receipt(name, generation, "volume"))).toBe(true);
      expect(existsSync(receipt(name, generation, "network"))).toBe(true);
      expect(existsSync(receipt(name, generation, "container"))).toBe(false);
      expect(current(name)).toBeUndefined();
      const lock = readFileSync(localLock(name), "utf8");
      writeFileSync(localLock(name), JSON.stringify({ ...JSON.parse(lock) as object, pid: process.pid }));
      refused(await eden("deploy", name), "EVE_DEPLOY_BUSY");
      expect(await inspect("container", reserved.ref, "{{.Id}}")).toBe(reserved.ref);
      writeFileSync(localLock(name), lock);

      const rerun = await eden("deploy", name);
      expect(rerun.ok, JSON.stringify(rerun)).toBe(true);
      const served = promoted(rerun, true);
      expect(served.volume.name).toBe((JSON.parse(intent) as { volumeName: string }).volumeName);
      expect(await inspect("container", id!, "{{.Id}}")).toBeUndefined();
      expect(await inspect("container", reserved.ref, "{{.Id}}")).toBeUndefined();
      await health(served.origin);
      expect(await eden("destroy", name)).toMatchObject({ ok: true, status: "destroyed" });
    } finally {
      await dispose(name);
    }

    const other = `probe-other-${run}`;
    const foreignNonce = "b".repeat(32);
    const foreignNetworkName = `eden-eve-probe-${foreignNonce}-disposable-network`;
    const foreignNetworkId = await docker(["network", "create", "--label", `${label}=${run}`,
      "--label", "dev.eden.role=probe", "--label", `dev.eden.probe=${foreignNonce}`, foreignNetworkName]);
    resources.push({ kind: "network", ref: foreignNetworkId, label, value: run });
    const foreignContainer = await container(`eden-eve-probe-${foreignNonce}-postgres-sidecar`, [
      "--network", foreignNetworkId, "--entrypoint", "/bin/sleep",
      "--label", "dev.eden.manager=eden", "--label", "dev.eden.schema=1", "--label", "dev.eden.provider=docker",
      "--label", "dev.eden.role=probe", "--label", `dev.eden.probe=${foreignNonce}`,
      "--label", "dev.eden.probe-job=postgres-sidecar",
    ], undefined, ["300"]);
    await docker(["start", foreignContainer]);
    // Records a moved folder, another engine and a stray file leave behind. They must not block anything.
    const stale = join(target(other), "preparations");
    for (const [nonce, change] of [["c".repeat(32), { projectId: "0".repeat(64) }], ["d".repeat(32), { engineId: "another-engine" }],
      ["e".repeat(32), {}]] as const) {
      mkdirSync(join(stale, nonce), { recursive: true });
      writeFileSync(join(stale, nonce, "intent.json"), JSON.stringify({
        schemaVersion: 1, target: "docker", status: "intent", operation: "prepare", engineId: engine,
        projectId: createHash("sha256").update(project).digest("hex"), generationId: `docker-${nonce}`, nonce, ...change,
      }));
    }
    writeFileSync(join(stale, "e".repeat(32), "probe-postgres-sidecar-intent.json"), "disputed");
    writeFileSync(join(stale, ".DS_Store"), "stray");
    try {
      const otherResult = await eden("deploy", other, { envFile: secondEnv });
      expect(otherResult.ok, JSON.stringify(otherResult)).toBe(true);
      const otherServed = promoted(otherResult, true);
      await health(otherServed.origin);
      const survives = async () => {
        expect(await inspect("container", foreignContainer, "{{.Id}}")).toBe(foreignContainer);
        expect(await inspect("network", foreignNetworkId, "{{.Id}}")).toBe(foreignNetworkId);
        expect(await inspect("container", otherServed.container.id, "{{.State.Running}}")).toBe("true");
      };
      for (const kind of ["interrupt-port-before-container", "interrupt-port-after-create", "interrupt-port-after-start"] as const) {
        const killed = `${kind.slice("interrupt-port-".length)}-${run}`;
        try {
          expect(await invocation("deploy", killed, { fault: { kind } })).toMatchObject({ signal: "SIGKILL", stdout: "" });
          const probes = probeResources(killed);
          const portJobs = [];
          for (const resource of probes.filter((item) => item.kind === "container")) {
            if (await inspect("container", resource.ref, '{{index .Config.Labels "dev.eden.probe-job"}}') === "port-allocation") {
              portJobs.push(resource);
            }
          }
          if (kind === "interrupt-port-before-container") {
            expect(portJobs).toEqual([]);
          } else {
            expect(portJobs).toHaveLength(1);
            expect(await inspect("container", portJobs[0]!.ref, "{{.State.Running}}"))
              .toBe(kind === "interrupt-port-after-start" ? "true" : "false");
          }
          expect(probes.some((resource) => resource.kind === "network")).toBe(true);
          const rerun = await eden("deploy", killed);
          expect(rerun.ok, JSON.stringify(rerun)).toBe(true);
          expect(rerun.warnings).not.toContainEqual(expect.objectContaining({ id: "EVE_DOCKER_PROBES_RETAINED" }));
          for (const resource of probes) {
            expect(await inspect(resource.kind, resource.ref, "{{.Id}}")).toBeUndefined();
          }
          const served = promoted(rerun, true);
          await health(served.origin);
          expect(await eden("destroy", killed)).toMatchObject({ ok: true, status: "destroyed" });
          await survives();
        } finally {
          await dispose(killed);
        }
      }
      const direct = `probe-direct-${run}`;
      try {
        expect(await invocation("deploy", direct, { fault: { kind: "interrupt-port-after-start" } })).toMatchObject({
          signal: "SIGKILL", stdout: "",
        });
        const probes = probeResources(direct);
        expect(probes.length).toBeGreaterThan(0);
        expect(await eden("destroy", direct)).toMatchObject({ ok: true, status: "absent", warnings: [] });
        for (const resource of probes) {
          expect(await inspect(resource.kind, resource.ref, "{{.Id}}")).toBeUndefined();
        }
        await survives();
      } finally {
        await dispose(direct);
      }
      const unproved = `probe-unproved-${run}`;
      try {
        expect(await invocation("deploy", unproved, { fault: { kind: "interrupt-preflight" } })).toMatchObject({
          signal: "SIGKILL", stdout: "",
        });
        const probes = probeResources(unproved);
        const sidecar = probes.find((resource) => resource.kind === "container");
        expect(sidecar).toBeDefined();
        const rerun = await eden("deploy", unproved);
        expect(rerun.ok, JSON.stringify(rerun)).toBe(true);
        expect(rerun.warnings).toContainEqual(expect.objectContaining({
          id: "EVE_DOCKER_PROBES_RETAINED", message: expect.stringContaining("-postgres-sidecar"),
        }));
        for (const resource of probes.filter((item) => item.kind === "network")) {
          expect(await inspect(resource.kind, resource.ref, "{{.Id}}")).toBeUndefined();
        }
        expect(await inspect("container", sidecar!.ref, "{{.Id}}")).toBe(sidecar!.ref);
        const served = promoted(rerun, true);
        await health(served.origin);
        const destroyed = await eden("destroy", unproved);
        expect(destroyed).toMatchObject({ ok: true, status: "destroyed" });
        expect(destroyed.warnings).toContainEqual(expect.objectContaining({ id: "EVE_DOCKER_PROBES_RETAINED" }));
        expect(await inspect("container", sidecar!.ref, "{{.Id}}")).toBe(sidecar!.ref);
        await survives();
      } finally {
        await dispose(unproved);
      }
      expect(await eden("destroy", other)).toMatchObject({ ok: true, status: "destroyed", warnings: [] });
    } finally {
      await dispose(other);
    }
  }, 3 * timeout);

  test("finishes an update killed during the migration once the migration has ended", async () => {
    const name = `crash-update-${run}`;
    try {
      const first = await eden("deploy", name);
      expect(first.ok, JSON.stringify(first)).toBe(true);
      const original = promoted(first, true);
      const generation = first.candidate!.generationId;
      await health(original.origin);
      await docker(["exec", original.container.id, "sh", "-c", `printf kept > ${mount}/eden-test-sentinel`]);
      expect(await invocation("deploy", name, { fault: { kind: "interrupt-update" } })).toMatchObject({
        signal: "SIGKILL", stdout: "",
      });
      const pending = latestIntent(name, (id) => id !== generation);
      const intent = readFileSync(receipt(name, pending, "intent"), "utf8");
      const reserved = reservation(name);
      const migration = JSON.parse(readFileSync(receipt(name, pending, "probe-migration-created"), "utf8"));
      expect(migration).toMatchObject({ engineId: engine, role: "migration", id: expect.stringMatching(containerId) });
      expect(migration.networkId).not.toBe(original.network.id);
      expect(await inspect("container", migration.id, "{{.State.Running}}")).toBe("true");
      expect(existsSync(receipt(name, pending, "probe-migration-removed"))).toBe(false);
      expect(JSON.parse(intent)).toMatchObject({ priorGenerationId: generation, priorContainerId: original.container.id });
      expect(existsSync(receipt(name, pending, "deployed"))).toBe(false);
      expect(current(name)).toBe(generation);
      expect(await inspect("container", original.container.id, "{{.State.Running}}")).toBe("false");
      expect(await inspect("container", reserved.ref, "{{.Id}}")).toBe(reserved.ref);

      const rerun = await eden("deploy", name);
      expect(rerun.ok, JSON.stringify(rerun)).toBe(true);
      const served = promoted(rerun);
      expect(served).toMatchObject({ origin: original.origin, volume: original.volume, network: original.network });
      expect(await inspect("container", migration.id, "{{.Id}}")).toBeUndefined();
      expect(await inspect("container", original.container.id, "{{.Id}}")).toBeUndefined();
      expect(await docker(["exec", served.container.id, "cat", `${mount}/eden-test-sentinel`])).toBe("kept");
      await health(served.origin);
      expect(await eden("destroy", name)).toMatchObject({ ok: true, status: "destroyed" });
      await postgresStillRunning();
    } finally {
      await dispose(name);
    }
  }, 3 * timeout);
});

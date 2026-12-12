import { createHash } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";

import { runEveDockerCommand } from "../src/eve-docker-command.js";
import { selectDockerEngine } from "../src/eve-docker-engine.js";
import { type EveSandboxBuildPolicy } from "../src/eve-docker-sandbox-build.js";
import {
  SANDBOX_NODE_PIN, sandboxBrokerSpec, sandboxNetworkSpec, sandboxServiceSpec, sandboxSpecDigest, sandboxVolumeSpec,
  type SandboxImageSpec, type SandboxResourceReceipt, type SandboxResourceSpec,
} from "../src/eve-docker-sandbox-resources.js";
import { dockerLayout, dockerProjectId, dockerTargetKey } from "../src/eve-docker-state.js";
import { type EveCliCommand, type EveCliInvocation } from "../src/eve.js";
import { runEdenCli } from "../src/index.js";

const PACKAGE = "@moinulmoin/eden-sandbox-docker";
const VERSION = "0.17.1";
const POLICY = { target: "docker", dockerProviderVersion: VERSION } as const;
const ENGINE = "eden-command-fixture-engine";
const SECRET = "synthetic-command-secret-not-a-credential";
const POSTGRES = `postgres://runner:${SECRET}@database.example/command_fixture`;
const ID = (value: string) => createHash("sha256").update(value).digest("hex");
const RELEASE = "1".repeat(32);
const GENERATION = `docker-${RELEASE}`;
const cleanups: (() => Promise<unknown>)[] = [];
const pointerFailures = vi.hoisted(() => ({ path: "", operation: "lstat" }));

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      if (pointerFailures.operation === "lstat" && args[0] === pointerFailures.path) throw Object.assign(new Error("private-pointer-fixture-read-error"), { code: "EIO" });
      return actual.lstat(...args);
    },
    async readlink(...args: Parameters<typeof actual.readlink>) {
      if (pointerFailures.operation === "readlink" && args[0] === pointerFailures.path) throw Object.assign(new Error("private-pointer-fixture-link-error"), { code: "EACCES" });
      return actual.readlink(...args);
    },
  };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  pointerFailures.path = "";
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function put(root: string, path: string, value: unknown) {
  await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 });
  await writeFile(join(root, path), `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-sbc-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const projectRoot = join(root, "project");
  await mkdir(bin);
  await mkdir(join(projectRoot, "agent"), { recursive: true });
  await put(projectRoot, "package.json", { name: "command-fixture", dependencies: { eve: "1.7.0", [PACKAGE]: VERSION } });
  await writeFile(join(projectRoot, "agent/sandbox.ts"), `import { defineSandbox } from "eve/sandbox";
import { EdenDockerSandbox } from "${PACKAGE}";
export const environment = EdenDockerSandbox.environment({ egress: "none" });
export default defineSandbox(() => environment.open());
`);
  const envFile = join(root, "runtime.env");
  await writeFile(envFile, `WORKFLOW_POSTGRES_URL=${POSTGRES}\nMODEL_TOKEN=${SECRET}\n`, { mode: 0o600 });
  const socket = `unix://${join(root, "d")}`;
  const server = createServer((connection) => connection.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(join(root, "d"), resolve);
  });
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await copyFile(fileURLToPath(new URL("./eve-docker-sandbox-command-fake.mjs", import.meta.url)), join(bin, "docker"));
  await chmod(join(bin, "docker"), 0o700);
  await put(bin, "config.json", { socket, info: `linux ${ENGINE} 28.3.3\n` });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  vi.stubEnv("DOCKER_HOST", socket);
  vi.stubEnv("DOCKER_CONTEXT", "");
  vi.stubEnv("EDEN_TELEMETRY", "0");
  const invocation: EveCliInvocation = {
    kind: "invocation", command: "preflight", target: "docker", environment: "preview", name: "command-fixture", projectRoot, envFile, json: true,
  };
  return { root, bin, projectRoot, envFile, socket, invocation, layout: dockerLayout({ projectRoot, environment: "preview", name: "command-fixture" }) };
}

type Project = Awaited<ReturnType<typeof setup>>;

async function run(project: Project, command: EveCliCommand = "preflight", sandboxPolicy: EveSandboxBuildPolicy = POLICY) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const outcome = await runEveDockerCommand({ ...project.invocation, command }, project.root,
    (line) => stdout.push(line), (line) => stderr.push(line), { sandboxPolicy });
  expect(stdout).toHaveLength(1);
  expect(stderr).toEqual([]);
  const output = JSON.parse(stdout[0]!) as Record<string, unknown>;
  expect(output).toMatchObject({ command: `eden ${command}`, target: "docker", ok: false,
    error: { code: expect.stringMatching(/^[A-Z][A-Z0-9_]+$/u), remediation: expect.stringMatching(/\S/u) } });
  expect(JSON.stringify(output).includes(SECRET)).toBe(false);
  return { outcome, output };
}

async function tree(root: string): Promise<unknown[]> {
  const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const result: unknown[] = [];
  for (const name of entries.sort()) {
    const path = join(root, name);
    const info = await lstat(path);
    result.push(info.isDirectory() ? { name, directory: await tree(path), mode: info.mode & 0o777 } : {
      name, inode: info.ino, mode: info.mode & 0o777,
      ...(info.isSymbolicLink() ? { link: await readlink(path) } : { bytes: (await readFile(path)).toString("base64") }),
    });
  }
  return result;
}

async function readOnlyDaemon(project: Project, untouched = false) {
  const log = await readFile(join(project.bin, "requests.ndjson"), "utf8").catch(() => "");
  expect(log.includes(SECRET)).toBe(false);
  const requests = log.trim() === "" ? [] : log.trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; envNames: string[] });
  if (untouched) expect(requests).toEqual([]);
  else {
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.args.slice(0, 3)).toEqual(["--host", project.socket, "info"]);
      expect(request.envNames).not.toContain("MODEL_TOKEN");
    }
  }
  expect(await readFile(join(project.bin, "mutations.ndjson"), "utf8").catch(() => "")).toBe("");
  expect(await readdir(project.layout.lockRoot).catch(() => [])).toEqual([]);
}

function receipt(spec: SandboxResourceSpec, key: string): SandboxResourceReceipt {
  return { version: 1, spec, specDigest: sandboxSpecDigest(spec), id: spec.kind === "volume" ? spec.name : ID(key),
    state: spec.kind === "container" ? { running: false, restart: "no", networkIds: spec.role === "service" ? [spec.networks[0]!.id] : spec.networks.map((network) => network.id).sort() } : null };
}

async function step(root: string, name: string, subject: unknown, value: unknown) {
  const intent = { version: 1, status: "intent", engineId: ENGINE, subject };
  await put(root, `${name}-intent.json`, intent);
  await put(root, `${name}-verified.json`, { version: 1, status: "verified", engineId: ENGINE, intentDigest: ID(JSON.stringify(intent)), value });
}

async function admin(root: string, key: string, operation: "reconcile" | "canaries" | "fence", brokerId: string, epoch: number) {
  await put(root, `${key}-intent.json`, { status: "intent", brokerId, operation, epoch });
  await put(root, `${key}-verified.json`, { status: "verified", brokerId, beforeEpoch: epoch, epoch: epoch + 1,
    admission: operation === "canaries" ? "canaries" : "fenced", reconciled: true, active: 0 });
}

async function history(project: Project, promoted = true) {
  const identity = { projectId: dockerProjectId(project.projectRoot), environment: "preview" as const, name: "command-fixture", instance: "2".repeat(32) };
  const base = { identity, engineId: ENGINE };
  const imageId = `sha256:${ID("service-image")}`;
  const common = { ...base, release: RELEASE, imageId, platform: "linux/arm64" as const, imageEnvNames: ["NODE_VERSION", "PATH", "YARN_VERSION"] };
  const app = receipt(sandboxNetworkSpec({ ...base, role: "app" }), "app");
  const control = receipt(sandboxNetworkSpec({ ...base, role: "control", birth: "3".repeat(32) }), "control");
  const ledger = receipt(sandboxVolumeSpec({ ...base, role: "ledger", birth: "4".repeat(32) }), "ledger");
  const broker = receipt(sandboxBrokerSpec({ ...common, imageId: `sha256:${ID("broker-image")}`, control, ledger, config: {
    version: 1, ...identity, engineId: ENGINE, egress: "none", workerImageId: `sha256:${ID("worker-image")}`, proxyIpc: null,
  } }), "broker");
  const databaseFingerprint = ID(JSON.stringify(["database.example", 5432, "command_fixture"]));
  const service = receipt(sandboxServiceSpec({ ...common, app, control, generationId: GENERATION, databaseFingerprint, port: 43123, envNames: ["MODEL_TOKEN", "WORKFLOW_POSTGRES_URL"] }), "service");
  const resources = { app, control, ledger, broker };
  const intent = {
    schemaVersion: 2, target: "docker", status: "intent", engineId: ENGINE, ...identity, generationId: GENERATION,
    releaseId: RELEASE, reservationNonce: "5".repeat(32), sourceDigest: ID("source"), outputDigest: ID("output"),
    eveVersion: "1.7.0", workflowWorld: "@workflow/world-postgres", workflowWorldVersion: "5.5.2", databaseFingerprint,
    runtimeVariableNames: ["MODEL_TOKEN", "WORKFLOW_POSTGRES_URL"], imageId, host: "127.0.0.1", requestedPort: 43123,
    containerName: service.spec.name, priorGenerationId: null, priorContainerId: null,
    sandbox: { provider: "eden-docker", protocol: 1, egress: "none" }, providerVersion: VERSION, preparedProductDigest: ID("prepared"),
    resources: Object.fromEntries(Object.entries(resources).map(([role, { spec }]) => [role, {
      kind: spec.kind, name: spec.name, birth: spec.kind === "container" ? null : spec.birth, inherited: null,
    }])),
  };
  const root = join(project.layout.generationsRoot, GENERATION);
  await put(root, "intent.json", intent);
  if (!promoted) return { root, intent, resources, service };
  for (const [role, value] of Object.entries(resources)) {
    await put(root, `${role}-intent.json`, { status: "intent", generationId: GENERATION, spec: value.spec });
    await put(root, `${role}-created.json`, { status: "created", generationId: GENERATION, receipt: value });
  }
  await put(root, "service-intent.json", { status: "intent", generationId: GENERATION, spec: service.spec });
  await put(root, "container.json", { status: "created", generationId: GENERATION, receipt: service, id: service.id, name: service.spec.name });
  const images = ["worker-image", "broker-image"].map((role) => {
    const spec: SandboxImageSpec = { version: 1, ...base, kind: "image", role: role as SandboxImageSpec["role"], release: RELEASE,
      platform: "linux/arm64", nodePin: SANDBOX_NODE_PIN, sourceContextDigest: ID(role),
      name: `eden-docker-${role}-${dockerTargetKey(identity.environment, identity.name)}-${identity.instance}-${RELEASE}`,
      labels: { "dev.eden.manager": "eden", "dev.eden.schema": "1", "dev.eden.provider": "docker", "dev.eden.project": identity.projectId,
        "dev.eden.environment": identity.environment, "dev.eden.name": identity.name, "dev.eden.instance": identity.instance, "dev.eden.role": role, "dev.eden.release": RELEASE },
    };
    return { version: 1, spec, specDigest: sandboxSpecDigest(spec), id: `sha256:${ID(role)}`, os: "linux", architecture: "arm64",
      envNames: role === "worker-image" ? ["HOME", "LANG", "NODE_VERSION", "PATH", "TERM", "TMPDIR", "YARN_VERSION"] : common.imageEnvNames };
  });
  for (const image of images) {
    await put(root, `${image.spec.role}-intent.json`, { status: "intent", spec: image.spec });
    await put(root, `${image.spec.role}-verified.json`, { status: "verified", receipt: image });
  }
  await put(root, "images.json", { images });
  await step(root, "broker-start", broker, { ...broker, state: { ...broker.state, running: true } });
  await admin(root, "broker-reconcile", "reconcile", broker.id, 1);
  await put(root, "migration-intent.json", { status: "intent", imageId, predecessorQuiesced: false });
  await put(root, "migration-verified.json", { status: "verified", imageId });
  const attached = { ...service, state: { ...service.state, networkIds: [app.id, control.id].sort() } };
  await step(root, "service-control-attach", { service, control }, attached);
  await step(root, "service-start", service, { ...attached, state: { ...attached.state, running: true } });
  await admin(root, "canary-allow", "canaries", broker.id, 2);
  await admin(root, "canary-fence", "fence", broker.id, 3);
  const canary = { generationId: GENERATION, outputDigest: intent.outputDigest, preparedProductDigest: intent.preparedProductDigest, hashes: [ID("canary-one"), ID("canary-two")] };
  const canaries = canary.hashes.map((hash, index) => ({ version: 1, hash, birth: String(index + 6).repeat(32), templateKey: ID("template"),
    phase: "ended", volume: "removed", worker: { stage: "removed", birth: String(index + 8).repeat(32), imageId: `sha256:${ID("worker-image")}`, proxyBirth: null, id: ID(`canary-worker-${index}`) } }));
  await put(root, "canary-intent.json", { ...canary, status: "intent" });
  await put(root, "canary-proof.json", { ...canary, status: "verified", epoch: 4, admission: "fenced", reconciled: true, active: 0, isolation: true, cleanup: true, canaries });
  await put(root, "binding.json", { containerId: service.id, port: intent.requestedPort });
  await put(root, "deployed.json", { status: "deployed", containerId: service.id, port: intent.requestedPort, origin: `http://127.0.0.1:${intent.requestedPort}` });
  await symlink(`generations/${GENERATION}`, join(project.layout.targetRoot, "CURRENT"));
  return { root, intent, resources, service };
}

describe("internal Docker sandbox command boundary", () => {
  test.each(["pin", "inventory", "inspect"])("cancels a hung %s read at the caller's deadline", async (operation) => {
    const project = await setup();
    const engine = await selectDockerEngine(project.root);
    const path = join(project.bin, "docker");
    await writeFile(path, `#!${process.execPath}\nprocess.stdin.resume();setInterval(()=>{},1000);\n`, { mode: 0o700 });
    const signal = AbortSignal.timeout(100);
    const start = performance.now();
    const read = operation === "pin" ? engine.assertPinned(signal) : operation === "inventory" ? engine.read(["info"], signal)
      : engine.inspect("container", "a".repeat(64), ["ID"], signal);
    await expect(read).rejects.toMatchObject({ code: operation === "pin" ? "EVE_DOCKER_DAEMON_UNAVAILABLE" : "DEPLOY_INDETERMINATE" });
    expect(performance.now() - start).toBeLessThan(2000);
  });

  test("proves an absent image by its untagged name, its tag and its digest on the pinned engine, and still refuses an unproved error", async () => {
    const project = await setup();
    const name = `eden-docker-worker-image-${dockerTargetKey("preview", "command-fixture")}-${"2".repeat(32)}-${RELEASE}`;
    const refusing = await selectDockerEngine(project.root);
    await expect(refusing.inspect("image", name, ["Id"])).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE", message: "Docker did not prove the identity or absence of an exact resource." });
    await expect(refusing.inspect("image", `${name}:latest`, ["Id"])).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    await put(project.bin, "config.json", { socket: project.socket, info: `linux ${ENGINE} 28.3.3\n`, absent: true });
    const engine = await selectDockerEngine(project.root);
    for (const reference of [name, `${name}:latest`, `sha256:${ID("worker-image")}`]) await expect(engine.inspect("image", reference, ["Id"])).resolves.toBeUndefined();
    for (const [kind, field] of [["container", "Id"], ["network", "Id"], ["volume", "Name"]] as const) await expect(engine.inspect(kind, name, [field])).resolves.toBeUndefined();
    const requests = (await readFile(join(project.bin, "requests.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; envNames: string[] });
    expect(requests.every((request) => request.args.slice(0, 2).join(" ") === `--host ${project.socket}` && !request.envNames.includes("MODEL_TOKEN"))).toBe(true);
    const inspects = requests.filter((request) => request.args[3] === "inspect").map((request) => request.args.slice(2).join(" "));
    expect(inspects).toEqual([
      `image inspect --format [{{json .Id}}] ${name}`, `image inspect --format [{{json .Id}}] ${name}:latest`,
      `image inspect --format [{{json .Id}}] ${name}`, `image inspect --format [{{json .Id}}] ${name}:latest`, `image inspect --format [{{json .Id}}] sha256:${ID("worker-image")}`,
      `container inspect --format [{{json .Id}}] ${name}`, `network inspect --format [{{json .Id}}] ${name}`, `volume inspect --format [{{json .Name}}] ${name}`,
    ]);
  });

  test.each([
    { target: "cloudflare", dockerProviderVersion: VERSION },
    { target: "docker" },
    { target: "docker", dockerProviderVersion: `^${VERSION}` },
    { target: "docker", dockerProviderVersion: `${VERSION}-beta.1` },
    { target: "docker", dockerProviderVersion: "00.17.1" },
  ] satisfies EveSandboxBuildPolicy[])("refuses a non-exact internal policy before files or daemon access (%j)", async (sandboxPolicy) => {
    const project = await setup();
    const before = await tree(project.projectRoot);
    const { output } = await run(project, "deploy", sandboxPolicy);
    expect(output).toMatchObject({ candidate: null, error: { code: "EVE_DOCKER_SANDBOX_POLICY", remediation: expect.stringContaining("exact provider pin") } });
    expect(await tree(project.projectRoot)).toEqual(before);
    await readOnlyDaemon(project, true);
  });

  test.each(["EDEN_SANDBOX_BROKER_TOKEN", "EDEN_SANDBOX_BROKER_URL", "EDEN_SANDBOX_FUTURE", "EVE_DEV"])("refuses reserved %s without recording its value or mutating the daemon", async (name) => {
    const project = await setup();
    await writeFile(project.envFile, `WORKFLOW_POSTGRES_URL=${POSTGRES}\n${name}=${SECRET}\n`, { mode: 0o600 });
    const { output } = await run(project, "deploy");
    expect(output).toMatchObject(name === "EVE_DEV" ? {
      error: { code: "EVE_PREFLIGHT_FAILED" }, checks: expect.arrayContaining([expect.objectContaining({ status: "failed", message: expect.stringContaining("EVE_ENV_RESERVED_VARIABLE") })]),
    } : { error: { code: "EVE_ENV_RESERVED_VARIABLE", remediation: expect.stringContaining("Remove EDEN_SANDBOX_*") } });
    expect(await tree(project.layout.targetRoot)).toEqual([]);
    await readOnlyDaemon(project);
  });

  test.each(["preflight", "deploy", "destroy"] as const)("refuses a recorded wrong engine on %s and preserves its exact evidence", async (command) => {
    const project = await setup();
    const record = await history(project, false);
    await put(record.root, "intent.json", { ...record.intent, engineId: "another-command-engine" });
    const before = await tree(project.layout.targetRoot);
    const { output } = await run(project, command);
    expect(output).toMatchObject({ error: { code: "EVE_DOCKER_ENGINE_MISMATCH", remediation: expect.stringContaining("Select the engine recorded") } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test.each([1, 3, "2"])("refuses mixed or unknown history schema %j before downtime", async (schemaVersion) => {
    const project = await setup();
    const record = await history(project, false);
    await put(record.root, "intent.json", { ...record.intent, schemaVersion });
    const before = await tree(project.layout.targetRoot);
    const { output } = await run(project, "deploy");
    expect(output).toMatchObject({ error: { code: schemaVersion === 1 ? "EVE_DOCKER_SANDBOX_SWITCH" : "EVE_DOCKER_OWNERSHIP_UNPROVEN" } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test.each(["provider pin", "database"])("refuses a %s switch while preserving CURRENT and all receipts", async (change) => {
    const project = await setup();
    await history(project);
    const before = await tree(project.layout.targetRoot);
    if (change === "database") await writeFile(project.envFile, `WORKFLOW_POSTGRES_URL=${POSTGRES}_different\n`, { mode: 0o600 });
    else await put(project.projectRoot, "package.json", { name: "command-fixture", dependencies: { eve: "1.7.0", [PACKAGE]: "0.17.2" } });
    const { output } = await run(project, "deploy", change === "provider pin" ? { ...POLICY, dockerProviderVersion: "0.17.2" } : POLICY);
    expect(output).toMatchObject({ error: { code: "EVE_DOCKER_SANDBOX_SWITCH", remediation: expect.stringContaining("fresh --name") } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test.each(["intent only", "lost create", "unpromoted deployment"])("retains an interrupted %s transaction and names the internal destroy command", async (stage) => {
    const project = await setup();
    const record = await history(project, stage === "unpromoted deployment");
    if (stage === "unpromoted deployment") await unlink(join(project.layout.targetRoot, "CURRENT"));
    if (stage === "lost create") await put(record.root, "app-intent.json", { status: "intent", generationId: GENERATION, spec: record.resources.app.spec });
    const before = await tree(project.layout.targetRoot);
    const { output } = await run(project, "deploy");
    expect(output).toMatchObject({ error: { code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("node validation/docker-sandbox/transaction-driver.mjs destroy --project . --environment preview --name command-fixture") } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test("does not steal or remove an existing local transaction lock", async () => {
    const project = await setup();
    await history(project, false);
    await mkdir(project.layout.lockRoot);
    await writeFile(join(project.layout.lockRoot, "preview-command-fixture.lock"), "retained transaction lock\n", { mode: 0o600 });
    const before = await tree(project.layout.deploymentRoot);
    const { output } = await run(project, "deploy");
    expect(output).toMatchObject({ error: { code: "EVE_DEPLOY_BUSY", remediation: expect.stringContaining("transaction-driver.mjs destroy") } });
    expect(await tree(project.layout.deploymentRoot)).toEqual(before);
    expect(await readFile(join(project.bin, "requests.ndjson"), "utf8").catch(() => "")).toBe("");
  });

  test.each(["malformed JSON", "changed digest", "wrong generation", "missing", "world-readable", "symlink", "hardlink"])("refuses a %s receipt without repairing or deleting evidence", async (damage) => {
    const project = await setup();
    const record = await history(project);
    const path = join(record.root, "control-created.json");
    if (damage === "malformed JSON") await writeFile(path, "{");
    if (damage === "changed digest") await put(record.root, "control-created.json", { status: "created", generationId: GENERATION, receipt: { ...record.resources.control, specDigest: ID("tampered") } });
    if (damage === "wrong generation") await put(record.root, "control-created.json", { status: "created", generationId: `docker-${"f".repeat(32)}`, receipt: record.resources.control });
    if (damage === "missing") await unlink(path);
    if (damage === "world-readable") await chmod(path, 0o644);
    if (damage === "symlink") {
      const external = join(project.root, "external-receipt.json");
      await copyFile(path, external);
      await unlink(path);
      await symlink(external, path);
    }
    if (damage === "hardlink") await link(path, join(project.root, "hardlinked-receipt.json"));
    const before = await tree(project.layout.targetRoot);
    const { output } = await run(project, "destroy");
    expect(output).toMatchObject({ status: "failed", retainedImages: [], error: { code: "EVE_DOCKER_OWNERSHIP_UNPROVEN",
      remediation: expect.stringContaining("transaction-driver.mjs destroy --project . --environment preview --name command-fixture") } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test("refuses the reverse switch through public destroy without changing schema-v2 history", async () => {
    const project = await setup();
    await history(project);
    const before = await tree(project.layout.targetRoot);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runEdenCli(["destroy", "--target", "docker", "--project", project.projectRoot, "--name", "command-fixture", "--json"], {
      cwd: project.root, stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    });
    expect(exitCode).toBe(1);
    expect(stdout).toHaveLength(1);
    expect(stderr).toEqual([]);
    expect(JSON.parse(stdout[0]!)).toMatchObject({ ok: false, status: "failed",
      error: { code: "EVE_DOCKER_SANDBOX_SWITCH", remediation: expect.stringContaining("fresh --name") } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test.each([
    "worker-image-verified.json", "broker-start-intent.json", "service-start-verified.json", "service-control-attach-verified.json",
    "broker-reconcile-intent.json", "migration-verified.json", "canary-fence-verified.json", "canary-proof.json",
  ])("refuses CURRENT with missing %s before any target operation", async (filename) => {
    const project = await setup();
    const record = await history(project);
    await unlink(join(record.root, filename));
    const before = await tree(project.layout.targetRoot);
    const { output } = await run(project, "deploy");
    expect(output).toMatchObject({ error: { code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test.each(["intent digest", "epoch", "candidate digest"])("refuses a substituted %s proof without repairing CURRENT", async (damage) => {
    const project = await setup();
    const record = await history(project);
    const filename = damage === "intent digest" ? "service-start-verified.json" : damage === "epoch" ? "canary-fence-verified.json" : "canary-proof.json";
    const proof = JSON.parse(await readFile(join(record.root, filename), "utf8")) as Record<string, unknown>;
    await put(record.root, filename, { ...proof, ...(damage === "intent digest" ? { intentDigest: ID("foreign intent") } :
      damage === "epoch" ? { beforeEpoch: 99 } : { preparedProductDigest: ID("foreign candidate") }) });
    const before = await tree(project.layout.targetRoot);
    const { output } = await run(project, "destroy");
    expect(output).toMatchObject({ error: { code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test("refuses a canary tombstone without its removed worker receipt", async () => {
    const project = await setup();
    const record = await history(project);
    const path = join(record.root, "canary-proof.json");
    const proof = JSON.parse(await readFile(path, "utf8"));
    proof.canaries[0].worker = null;
    await put(record.root, "canary-proof.json", proof);
    const before = await tree(project.layout.targetRoot);
    const { output } = await run(project, "destroy");
    expect(output).toMatchObject({ error: { code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test.each(["regular file", "dangling", "outside target"])("refuses a %s CURRENT without changing its pointer or records", async (damage) => {
    const project = await setup();
    const record = await history(project);
    const pointer = join(project.layout.targetRoot, "CURRENT");
    await unlink(pointer);
    if (damage === "regular file") await writeFile(pointer, `generations/${GENERATION}\n`, { mode: 0o600 });
    else if (damage === "dangling") await symlink("generations/docker-00000000000000000000000000000000", pointer);
    else {
      const outside = join(project.root, "outside-generation");
      await mkdir(outside);
      await copyFile(join(record.root, "intent.json"), join(outside, "intent.json"));
      await symlink(outside, pointer);
    }
    const before = await tree(project.layout.targetRoot);
    const { output } = await run(project, "destroy");
    expect(output).toMatchObject({ error: { code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" } });
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test.each(["lstat", "readlink"])("names an unreadable CURRENT after %s fails without changing target evidence", async (operation) => {
    const project = await setup();
    await history(project);
    const before = await tree(project.layout.targetRoot);
    pointerFailures.path = join(project.layout.targetRoot, "CURRENT");
    pointerFailures.operation = operation;
    let result;
    try { result = await run(project, "destroy"); }
    finally { pointerFailures.path = ""; }
    expect(result.output).toMatchObject({ error: {
      code: "EVE_DOCKER_OWNERSHIP_UNPROVEN",
      message: expect.stringContaining("CURRENT pointer could not be read"),
      remediation: expect.stringContaining("inspect or repair its CURRENT"),
    } });
    expect((result.output.error as Record<string, unknown>).remediation).toContain("transaction-driver.mjs destroy --project . --environment preview --name command-fixture");
    expect(JSON.stringify(result.output)).not.toContain("private-pointer-fixture");
    expect(await tree(project.layout.targetRoot)).toEqual(before);
    await readOnlyDaemon(project);
  });

  test.each(["eden-docker", "just-bash"])("keeps public Docker parity for %s when the fifth argument is absent", async (provider) => {
    const project = await setup();
    if (provider === "just-bash") {
      await writeFile(join(project.projectRoot, "agent/sandbox.ts"), `import { defineSandbox } from "eve/sandbox";
import { JustBashSandbox } from "eve/sandbox/just-bash";
export const environment = JustBashSandbox.environment();
export default defineSandbox(() => environment.open());\n`);
      await writeFile(project.envFile, `MODEL_TOKEN=${SECRET}\n`, { mode: 0o600 });
    }
    const stdout: string[] = [];
    const stderr: string[] = [];
    const outcome = await runEveDockerCommand(project.invocation, project.root, (line) => stdout.push(line), (line) => stderr.push(line));
    const publicStdout: string[] = [];
    const exitCode = await runEdenCli(["preflight", "--target", "docker", "--project", project.projectRoot, "--env-file", project.envFile, "--name", "command-fixture", "--json"], {
      cwd: project.root, stdout: (line) => publicStdout.push(line), stderr: (line) => stderr.push(line),
    });
    expect(exitCode).toBe(1);
    expect(outcome.error).toBeDefined();
    expect(stdout).toHaveLength(1);
    expect(publicStdout).toEqual(stdout);
    expect(stderr).toEqual([]);
    const output = JSON.parse(stdout[0]!);
    if (provider === "eden-docker") expect(output).toMatchObject({ error: { code: "EVE_PREFLIGHT_FAILED" }, checks: expect.arrayContaining([expect.objectContaining({ id: "EVE_SANDBOX_PROVIDER", status: "failed", remediation: expect.stringContaining("install just-bash") })]) });
    else {
      expect(output).toMatchObject({ error: { code: "EVE_DOCKER_POSTGRES_UNAVAILABLE" } });
      expect(output.checks).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "EVE_SANDBOX_PROVIDER", status: "failed" })]));
    }
    expect(stdout[0]!.includes(SECRET)).toBe(false);
    expect(await tree(project.layout.targetRoot)).toEqual([]);
    await readOnlyDaemon(project);
  });
});

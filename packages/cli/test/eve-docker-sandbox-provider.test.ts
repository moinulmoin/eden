import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";

import { writeEveDockerResult } from "../src/eve-docker-command.js";
import type { DockerEngine } from "../src/eve-docker-engine.js";
import {
  createSandboxJournal, MAX_SANDBOX_EVIDENCE_BYTES, readSandboxEvidence, sandboxEvidence, sandboxGenerationWriter, sandboxJournalEntries,
} from "../src/eve-docker-sandbox-journal.js";
import { applySandboxTarget, checkSandboxPreparations, destroySandboxTarget } from "../src/eve-docker-sandbox-provider.js";
import {
  buildSandboxImage, sandboxImageSpecs, sandboxOfflineHelperSpec, sandboxReservationSpec, sandboxResourceOperations, sandboxSpecDigest, sandboxVolumeSpec,
  type SandboxImageReceipt, type SandboxImageSpec, type SandboxResourceReceipt,
} from "../src/eve-docker-sandbox-resources.js";
import { readSandboxHistory } from "../src/eve-docker-sandbox-state.js";
import { dockerLayout, dockerProjectId } from "../src/eve-docker-state.js";
import type { EveProjectBuildCandidate } from "../src/eve-packaging.js";
import { readEveRuntimeConfig } from "../src/eve-runtime-config.js";
import type { EveCliError, EveCliExecutionRequest } from "../src/eve.js";

const seams = vi.hoisted(() => ({
  buildImage: vi.fn<(engine: DockerEngine, spec: SandboxImageSpec) => Promise<SandboxImageReceipt>>(),
  historyUnavailable: false,
  clearRefused: false,
  retirementUnavailable: false,
  syncDeniedPath: "",
  syncDeniedWhen: null as (() => boolean) | null,
  clearProofSyncRefused: false,
  appCreateRefused: false,
  unreceiptedApp: false,
  helperCreateRefused: false,
  helperVolumeRemoveRefused: false,
  ledgerCreateRefused: false,
  unreceiptedLedger: false,
  reservationReleaseRefused: false,
  pointerReadErrorCode: "",
  migrationRefused: false,
  canaryRefused: false,
  retainedWorkspaces: [] as { birth: string; key: string }[],
}));

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      if (seams.pointerReadErrorCode && args[0] === seams.pointerReadErrorCode) throw Object.assign(new Error("The fixture pointer cannot be read."), { code: "EIO" });
      return actual.lstat(...args);
    },
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (seams.clearProofSyncRefused && String(args[0]).endsWith("/current-clear-verified.json")) throw new Error("The fixture proof file cannot be synchronized.");
        if (args[0] === seams.syncDeniedPath && (seams.syncDeniedWhen?.() ?? true)) throw new Error("The fixture parent directory cannot be synchronized.");
        return sync();
      };
      return handle;
    },
  };
});

vi.mock("../src/eve-target-state.js", async (original) => {
  const actual = await original<typeof import("../src/eve-target-state.js")>();
  return {
    ...actual,
    eveTargetStateWriter(...args: Parameters<typeof actual.eveTargetStateWriter>) {
      const writer = actual.eveTargetStateWriter(...args);
      return { async clear(...values: Parameters<typeof writer.clear>) {
        return seams.clearRefused ? "uncleared" as const : writer.clear(...values);
      } };
    },
  };
});

vi.mock("../src/eve-docker-sandbox-state.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-sandbox-state.js")>();
  return {
    ...actual,
    async readSandboxHistory(...args: Parameters<typeof actual.readSandboxHistory>) {
      if (seams.historyUnavailable) throw new Error("The fixture history cannot be read.");
      return actual.readSandboxHistory(...args);
    },
  };
});

vi.mock("../src/eve-docker-sandbox-resources.js", async (original) => ({
  ...await original<typeof import("../src/eve-docker-sandbox-resources.js")>(),
  buildSandboxImage: (engine: DockerEngine, spec: SandboxImageSpec) => seams.buildImage(engine, spec),
}));
vi.mock("../src/eve-docker-postgres.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-postgres.js")>();
  return {
    ...actual,
    verifyEveDockerPostgres: async () => {},
    bootstrapEveDockerPostgres: async () => {
      if (seams.migrationRefused) throw new actual.EveDockerPostgresError("WORLD_MIGRATION_FAILED", "The Postgres World schema bootstrap did not complete inside the immutable Eve image.");
    },
  };
});
vi.mock("../src/eve-docker-resources.js", async (original) => {
  const actual = await original<typeof import("../src/eve-docker-resources.js")>();
  return {
    ...actual,
    proveDockerDatabaseAvailable: async () => {}, proveDockerHealth: async () => {},
    async retireDockerImage(...args: Parameters<typeof actual.retireDockerImage>) {
      if (seams.retirementUnavailable) throw new Error("The fixture image read is unavailable.");
      return actual.retireDockerImage(...args);
    },
  };
});
vi.mock("../src/eve-packaging.js", async (original) => ({
  ...await original<typeof import("../src/eve-packaging.js")>(), revalidateEveProjectCandidateInputs: async () => {},
}));
vi.mock("../src/eve-runtime-image.js", async (original) => ({
  ...await original<typeof import("../src/eve-runtime-image.js")>(), revalidateEveRuntimeCandidate: async () => {},
}));
vi.mock("../src/eve-docker-sandbox-canary.js", async (original) => ({
  ...await original<typeof import("../src/eve-docker-sandbox-canary.js")>(),
  runDockerSandboxCanary: async () => seams.canaryRefused
    ? { version: 1, ok: false, stage: "complete", code: "EVE_DOCKER_SANDBOX_PROBE", cleanup: "ended" }
    : { version: 1, ok: true, stage: "complete", code: "EVE_DOCKER_SANDBOX_CANARY_READY", cleanup: "ended" },
}));

const ENGINE = "eden-provider-fixture-engine";
const GENERATION = `docker-${"a".repeat(32)}`;
const APP_SECRET = "synthetic-provider-app-secret";
const POSTGRES = `postgres://runner:${APP_SECRET}@database.example/provider_fixture`;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const IMAGE = `sha256:${hash("runtime-image")}`;
const BASE_ENV = { NODE_VERSION: "24.22.3", PATH: "/usr/local/bin", YARN_VERSION: "1.22.22" };
const BROKER_ENTRY = ["/usr/bin/flock", "--nonblock", "--no-fork", "/var/lib/eden-sandbox/.writer.lock", "/usr/local/bin/node", "/opt/eden-sandbox/broker.mjs"];
const SERVICE_ENTRY = ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"];
const cleanups: (() => Promise<unknown>)[] = [];
const valuesFor = (args: readonly string[], flag: string) => args.flatMap((value, index) => value === flag ? [args[index + 1]!] : []);
const valueFor = (args: readonly string[], flag: string) => valuesFor(args, flag)[0];
// Docker evaluates an inspect template against its typed document; one segment that is not a Go
// field name sends the whole template to the raw JSON, where an omitted key is an error.
const JSON_ONLY: Readonly<Record<string, string>> = { Id: "ID", NanoCpus: "NanoCPUs" };
function templateValue(item: any, fields: readonly string[], field: string): unknown {
  const segments = field.split(".");
  const raw = fields.some((entry) => entry.split(".").some((segment) => JSON_ONLY[segment] !== undefined));
  let value: any = item;
  for (const segment of segments) {
    const key = segment === "ID" ? "Id" : segment === "NanoCPUs" ? "NanoCpus" : segment;
    if (raw && (value === null || typeof value !== "object" || !Object.hasOwn(value, key))) throw new Error("template parsing error: map has no entry for key");
    value = raw ? value[key] : value?.[key] ?? null;
  }
  return value;
}
// `docker info --format` evaluates against the typed document, where only Go field names resolve.
const SYSTEM_INFO: Readonly<Record<string, unknown>> = { MemoryLimit: true, SwapLimit: true, PidsLimit: true, CPUCfsQuota: true,
  SecurityOptions: ["name=seccomp,profile=builtin"], Architecture: "amd64" };
function infoTemplate(format: string): string {
  return format.replace(/\{\{json \.([A-Za-z]+)\}\}/gu, (_, name: string) => {
    if (!Object.hasOwn(SYSTEM_INFO, name)) throw new Error("template: can't evaluate field " + name);
    return JSON.stringify(SYSTEM_INFO[name]);
  });
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  seams.buildImage.mockReset();
  seams.historyUnavailable = false;
  seams.clearRefused = false;
  seams.retirementUnavailable = false;
  seams.syncDeniedPath = "";
  seams.syncDeniedWhen = null;
  seams.clearProofSyncRefused = false;
  seams.appCreateRefused = false;
  seams.unreceiptedApp = false;
  seams.helperCreateRefused = false;
  seams.helperVolumeRemoveRefused = false;
  seams.ledgerCreateRefused = false;
  seams.migrationRefused = false;
  seams.canaryRefused = false;
  seams.unreceiptedLedger = false;
  seams.reservationReleaseRefused = false;
  seams.pointerReadErrorCode = "";
  seams.retainedWorkspaces = [];
});

function fakeEngine(socket: string, brokerPath: string) {
  let serial = 100;
  const objects = { container: new Map<string, any>(), network: new Map<string, any>(), volume: new Map<string, any>(), image: new Map<string, any>() };
  const argv: string[][] = [];
  const find = (kind: keyof typeof objects, reference: string) => [...objects[kind].values()].find((item) => item.Id === reference || item.Name?.replace(/^\//u, "") === reference || item.tag === reference);
  objects.image.set(IMAGE, { Id: IMAGE, RepoTags: null, RepoDigests: null, Os: "linux", Architecture: "amd64", Config: {
    Env: Object.entries(BASE_ENV).map(([key, value]) => `${key}=${value}`), Labels: { "eden.eve.generation": GENERATION },
    Entrypoint: SERVICE_ENTRY, Cmd: null, User: "", WorkingDir: "/app",
  } });
  const engine: DockerEngine = {
    id: ENGINE, socket, async assertPinned() {},
    async inspect<T>(kind: keyof typeof objects, reference: string, fields: readonly string[]): Promise<T | undefined> {
      const item = find(kind, reference);
      return item === undefined ? undefined : fields.map((field) => templateValue(item, fields, field)) as T;
    },
    async read(args) {
      if (args[0] === "info") return infoTemplate(args.at(-1)!);
      if (args[1] === "inspect") {
        const item = find(args[0] as keyof typeof objects, args.at(-1)!);
        if (item === undefined) throw new Error("Missing fixture object");
        const wanted = [...valueFor(args, "--format")!.matchAll(/0\) "([A-Za-z_][A-Za-z0-9_]*)"/gu)].map((match) => match[1]);
        return wanted.length === 0 ? item.Config.Env.map((entry: string) => entry.split("=")[0]).sort().join("\n") :
          item.Config.Env.filter((entry: string) => wanted.includes(entry.split("=")[0])).map((entry: string) => JSON.stringify(entry)).join("\n");
      }
      const kind = args[0] === "ps" ? "container" : args[0] as "network" | "volume";
      let items = [...objects[kind].values()];
      for (const filter of valuesFor(args, "--filter")) {
        if (filter.startsWith("name=")) items = items.filter((item) => (item.Name ?? "").includes(filter.slice(5)));
        if (filter.startsWith("volume=")) items = items.filter((item) => item.Mounts.some((mount: any) => mount.Name === filter.slice(7)));
        if (filter.startsWith("ancestor=")) items = items.filter((item) => item.Image === filter.slice(9));
        if (filter.startsWith("label=")) {
          const equal = filter.indexOf("=", 6);
          items = items.filter((item) => (item.Config?.Labels ?? item.Labels)?.[filter.slice(6, equal)] === filter.slice(equal + 1));
        }
      }
      return items.map((item) => kind === "volume" ? item.Name : item.Id).sort().join("\n");
    },
    async mutate(args, values = {}) {
      argv.push([...args]);
      const labels = Object.fromEntries(valuesFor(args, "--label").map((entry) => { const split = entry.indexOf("="); return [entry.slice(0, split), entry.slice(split + 1)]; }));
      if (args[0] === "network" && args[1] === "create") {
        const id = (serial++).toString(16).padStart(64, "0");
        if (!seams.appCreateRefused || labels["dev.eden.role"] !== "network" || seams.unreceiptedApp) {
          objects.network.set(id, { Id: id, Name: args.at(-1), Driver: "bridge", Scope: "local", Internal: args.includes("--internal"), Attachable: false,
            Ingress: false, EnableIPv6: false, Options: {}, Labels: labels, IPAM: { Config: [{ Gateway: "172.28.0.1" }] } });
        }
        if (seams.appCreateRefused && labels["dev.eden.role"] === "network") throw new Error("The fixture lost the app network create reply.");
        return id;
      }
      if (args[0] === "volume" && args[1] === "create") {
        const name = args.at(-1)!;
        if (seams.ledgerCreateRefused && labels["dev.eden.role"] === "ledger") {
          if (seams.unreceiptedLedger) objects.volume.set(name, { Name: name, Driver: "local", Scope: "local", Options: {}, Labels: labels });
          throw new Error("The fixture refused ledger creation.");
        }
        objects.volume.set(name, { Name: name, Driver: "local", Scope: "local", Options: {}, Labels: labels });
        return name;
      }
      if (args[0] === "create") {
        if (seams.helperCreateRefused && labels["dev.eden.probe-job"] === "sandbox-disk") throw new Error("The fixture refused the capacity helper create.");
        const id = (serial++).toString(16).padStart(64, "0");
        const name = valueFor(args, "--name")!;
        const imageIndex = args.findIndex((arg) => arg.startsWith("sha256:"));
        const image = find("image", args[imageIndex]!) ?? [...objects.image.values()].find((item) => item.tag === args[imageIndex]);
        const mode = valueFor(args, "--network")!;
        const network = find("network", mode);
        const mounts = valuesFor(args, "--mount").map((entry) => Object.fromEntries(entry.split(",").map((part) => { const split = part.indexOf("="); return split === -1 ? [part, true] : [part.slice(0, split), part.slice(split + 1)]; })));
        // The CLI keeps a bare `NAME` when its environment lacks the variable; the daemon lets it replace an image entry.
        const envList = [...image.Config.Env];
        for (const key of valuesFor(args, "--env")) {
          const existing = envList.findIndex((entry: string) => entry.split("=")[0] === key);
          if (existing !== -1) envList.splice(existing, 1);
          envList.push(Object.hasOwn(values, key) ? `${key}=${String(values[key])}` : key);
        }
        const binding = valueFor(args, "--publish");
        const ports = binding === undefined ? {} : { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: binding.split(":")[1] }] };
        objects.container.set(id, {
          Id: id, Name: `/${name}`, Image: image.Id, State: { Running: false, ExitCode: 0 },
          Config: { Labels: { ...image.Config.Labels, ...labels }, Env: envList,
            Entrypoint: valueFor(args, "--entrypoint") === undefined ? image.Config.Entrypoint : [valueFor(args, "--entrypoint")],
            Cmd: imageIndex === args.length - 1 ? image.Config.Cmd : args.slice(imageIndex + 1), User: valueFor(args, "--user") ?? image.Config.User, WorkingDir: image.Config.WorkingDir,
            ...(valueFor(args, "--stop-timeout") === undefined ? {} : { StopTimeout: Number(valueFor(args, "--stop-timeout")) }) },
          Mounts: mounts.map((mount) => mount.type === "volume" ? { Type: "volume", Name: mount.src, Driver: "local", Destination: mount.dst, RW: !mount.readonly } : { Type: "bind", Source: mount.src, Destination: mount.dst, RW: true }),
          HostConfig: { RestartPolicy: { Name: "no" }, ...(mounts.length === 0 ? {} : { Mounts: mounts.map((mount) => ({ Type: mount.type, Source: mount.src, Target: mount.dst,
            ...(mount.readonly ? { ReadOnly: true } : {}), ...(mount["volume-nocopy"] ? { VolumeOptions: { NoCopy: true } } : {}) })) }),
            NetworkMode: mode, PortBindings: ports, Privileged: false, Devices: [], DeviceRequests: [], PidMode: "", ReadonlyRootfs: args.includes("--read-only"),
            CapAdd: [], CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Binds: [], VolumesFrom: [], ExtraHosts: valuesFor(args, "--add-host"),
            PublishAllPorts: false, IpcMode: "private", CgroupnsMode: "private", NanoCpus: 0, Memory: 0, MemorySwap: 0, PidsLimit: null },
          NetworkSettings: { Networks: { [network?.Name ?? mode]: { NetworkID: network?.Id ?? "", IPAddress: network ? "172.28.0.2" : "", GlobalIPv6Address: "",
            Aliases: network === undefined ? [] : [name, id.slice(0, 12), ...valuesFor(args, "--network-alias")] } }, Ports: ports },
        });
        if (labels["dev.eden.role"] === "broker") {
          const config = JSON.parse(values.EDEN_SANDBOX_BROKER_CONFIG!);
          writeFileSync(brokerPath, JSON.stringify({ epoch: 1, admission: "fenced", reconciled: false, instance: config.instance, workerImageId: config.workerImageId,
            egress: config.egress, proxyIpcBirth: config.proxyIpc?.birth ?? null, canaries: [],
            key: hash(`${config.environment}\n${config.name}`).slice(0, 24),
            labels: Object.fromEntries(Object.entries(labels).filter(([key]) => !["dev.eden.role", "dev.eden.release"].includes(key))),
            retainedWorkspaces: seams.retainedWorkspaces }));
        }
        return id;
      }
      if (args[0] === "start" || args[0] === "stop") find("container", args.at(-1)!).State.Running = args[0] === "start";
      else if (args[0] === "update") find("container", args.at(-1)!).HostConfig.RestartPolicy.Name = valueFor(args, "--restart");
      else if (args[0] === "network" && args[1] === "connect") {
        const network = find("network", args[2]!);
        find("container", args[3]!).NetworkSettings.Networks[network.Name] = { NetworkID: network.Id, IPAddress: "172.29.0.2", GlobalIPv6Address: "", Aliases: [] };
      } else if (args[0] === "rm") {
        if (seams.reservationReleaseRefused && find("container", args.at(-1)!)?.Config.Labels["dev.eden.role"] === "reservation") throw new Error("The fixture refused the reservation release.");
        objects.container.delete(args.at(-1)!);
      }
      else if (args[1] === "rm") {
        const kind = args[0] as "network" | "volume" | "image";
        const item = find(kind, args.at(-1)!.replace(/:latest$/u, ""));
        if (seams.helperVolumeRemoveRefused && item?.Labels?.["dev.eden.probe-job"] === "sandbox-disk-volume") throw new Error("The fixture refused the scratch volume removal.");
        if (item !== undefined) objects[kind].delete(kind === "volume" ? item.Name : item.Id);
      } else throw new Error("Unsupported fixture mutation");
      return "";
    },
  };
  async function buildImage(_engine: DockerEngine, spec: SandboxImageSpec): Promise<SandboxImageReceipt> {
    const id = `sha256:${hash(spec.name)}`;
    const worker = spec.role === "worker-image", proxy = spec.role === "proxy-image";
    const environment = worker ? { ...BASE_ENV, HOME: "/workspace/.home", LANG: "C.UTF-8", TERM: "dumb", TMPDIR: "/tmp" } : BASE_ENV;
    objects.image.set(id, { Id: id, tag: spec.name, RepoTags: [`${spec.name}:latest`], RepoDigests: [], Os: "linux", Architecture: "amd64", Config: {
      Env: Object.entries(environment).map(([key, value]) => `${key}=${value}`), Labels: spec.labels,
      Entrypoint: worker ? ["/opt/eden-sandbox/worker-init"] : proxy ? ["node", "/opt/eden-egress/proxy.mjs"] : BROKER_ENTRY, Cmd: worker ? ["none"] : null,
      User: worker || proxy ? "1000:1000" : "", WorkingDir: worker ? "/workspace" : "",
    } });
    return { version: 1, spec, specDigest: sandboxSpecDigest(spec), id, os: "linux", architecture: "amd64", envNames: Object.keys(environment).sort() };
  }
  return { engine, objects, argv, find, buildImage };
}

async function setup(additionalEnvironment = "") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-sbp-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const projectRoot = join(root, "project");
  const bin = join(root, "bin");
  await mkdir(projectRoot);
  await mkdir(bin);
  const state = fakeEngine(`unix://${join(root, "d")}`, join(bin, "broker.json"));
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://fixture");
    const path = decodeURIComponent(url.pathname.replace(/^\/v1\.44/u, ""));
    let value: unknown;
    if (path === "/info") value = { ID: ENGINE, OSType: "linux" };
    else if (path === "/containers/json") {
      const filters = JSON.parse(url.searchParams.get("filters") ?? "{}") as { volume?: string[] };
      value = [...state.objects.container.values()].filter((container) => filters.volume === undefined ||
        filters.volume.every((name) => container.Mounts.some((mount: any) => mount.Type === "volume" && mount.Name === name)))
        .map((container) => ({ Id: container.Id, Names: [container.Name], Mounts: container.Mounts }));
    }
    else if (path.startsWith("/containers/") && path.endsWith("/json")) value = state.find("container", path.slice(12, -5));
    else if (path.startsWith("/volumes/")) value = state.find("volume", path.slice(9));
    response.writeHead(value === undefined ? 404 : 200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(value ?? {}));
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(join(root, "d"), resolve); });
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await copyFile(fileURLToPath(new URL("./eve-docker-sandbox-provider-docker.mjs", import.meta.url)), join(bin, "docker"));
  await chmod(join(bin, "docker"), 0o700);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  seams.buildImage.mockImplementation(state.buildImage);
  const envFile = join(root, "runtime.env");
  writeFileSync(envFile, `WORKFLOW_POSTGRES_URL=${POSTGRES}\nMODEL_TOKEN=${APP_SECRET}\n${additionalEnvironment}`, { mode: 0o600 });
  const runtimeConfig = await readEveRuntimeConfig(envFile, { cwd: root });
  cleanups.push(async () => runtimeConfig.dispose());
  const request: EveCliExecutionRequest = { command: "deploy", cwd: root, projectRoot, environment: "preview", name: "provider-fixture", envFile, json: true };
  const layout = dockerLayout(request);
  const generationRoot = join(layout.generationsRoot, GENERATION);
  await mkdir(generationRoot, { recursive: true, mode: 0o700 });
  const metadata = { version: 1 as const, nodeId: "__root__" as const, provider: "eden-docker" as const, protocol: 1 as const, providerVersion: "0.17.1", egress: "none" as const,
    sourceId: "sandbox.ts", sourcePath: "agent/sandbox.ts", exportName: "sandbox", environmentExportName: "environment", revisionHash: hash("source"),
    manifestSha256: hash("manifest"), preparedSha256: hash("prepared"), artifactSha256: hash("artifact"), descriptorSha256: hash("descriptor"),
    templateKey: "a".repeat(64), bindingSha256: hash("binding"), helperSha256: hash("helper") };
  const candidate: EveProjectBuildCandidate = { generationId: GENERATION, generationRoot, snapshotRoot: join(generationRoot, "snapshot"), inputManifestPath: join(generationRoot, "inputs.json"),
    packageManager: "npm", packageManagerVersion: "11.13.0", installCommand: ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
    buildCommand: ["./node_modules/.bin/eve", "build"], eveExecutable: "node_modules/.bin/eve", eveVersion: "1.7.0", packageJsonSha256: hash("package"), lockfileSha256: hash("lock"),
    sourceDigest: hash("source"), snapshotDigest: hash("snapshot"), generatedOutput: { entrypointPath: ".output/server/index.mjs", sha256: hash("entry"), regularFile: true,
      symlinkEscape: false, outputDigest: hash("output"), fileCount: 1 }, sandboxCache: null,
    dockerSandbox: { provider: "eden-docker", protocol: 1, egress: "none", templateKeys: [metadata.templateKey], canary: { metadata, metadataSha256: hash("metadata") } },
    runtimeVariableNames: runtimeConfig.seam.variableNames };
  const writer = sandboxGenerationWriter(layout, generationRoot);
  return { ...state, root, bin, brokerPath: join(bin, "broker.json"), request, layout, candidate, runtimeConfig, writer, metadata, runtimeImageId: IMAGE };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function apply(fixture: Fixture, afterPromotion: () => void = () => {}) {
  const promoted: unknown[] = [];
  const outcome = await applySandboxTarget({ request: fixture.request, engine: fixture.engine,
    history: await readSandboxHistory(fixture.layout, fixture.request, fixture.engine.id), candidate: fixture.candidate, runtimeConfig: fixture.runtimeConfig,
    imageId: fixture.runtimeImageId, firstPort: 43123, providerVersion: "0.17.1", preparedProductDigest: fixture.metadata.preparedSha256, writer: fixture.writer,
    result: { command: "eden deploy", target: "docker", ok: true, environment: "preview", name: "provider-fixture", checks: [], warnings: [], candidate: null },
    onPromotion: (result) => { promoted.push(result); afterPromotion(); },
  });
  const lines: string[] = [];
  const errors: string[] = [];
  writeEveDockerResult("deploy", true, (line) => lines.push(line), (line) => errors.push(line), {
    selectors: fixture.request, result: outcome.result, error: outcome.failure,
  });
  expect(lines).toHaveLength(1);
  expect(errors).toEqual([]);
  return { ...outcome, promoted, output: JSON.parse(lines[0]!), serialized: lines[0]! };
}

async function evidence(root: string): Promise<string> {
  let result = "";
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) result += await evidence(join(root, entry.name));
    else if (entry.isFile()) result += await readFile(join(root, entry.name), "utf8");
  }
  return result;
}

async function destroy(fixture: Fixture) {
  return destroySandboxTarget({ request: { ...fixture.request, command: "destroy" }, engine: fixture.engine,
    history: await readSandboxHistory(fixture.layout, fixture.request, ENGINE), checks: [], warnings: [] });
}

async function nextGeneration(fixture: Fixture, generationId: string, image = structuredClone(fixture.find("image", fixture.runtimeImageId))) {
  const generationRoot = join(fixture.layout.generationsRoot, generationId);
  await mkdir(generationRoot, { mode: 0o700 });
  fixture.candidate = { ...fixture.candidate, generationId, generationRoot };
  fixture.writer = sandboxGenerationWriter(fixture.layout, generationRoot);
  fixture.runtimeImageId = `sha256:${hash(generationId)}`;
  fixture.objects.image.set(fixture.runtimeImageId, { ...image, Id: fixture.runtimeImageId,
    Config: { ...image.Config, Labels: { "eden.eve.generation": generationId } } });
}

async function delayBrokerAdmin(fixture: Fixture, failures: number, exit = 75) {
  const path = join(fixture.bin, "docker");
  const source = await readFile(path, "utf8");
  const marker = '  const state = JSON.parse(readFileSync(statePath, "utf8"));';
  expect(source).toContain(marker);
  writeFileSync(path, source.replace(marker, `${marker}
  if (operation === "status" && state.epoch === 1 && (state.readyAttempts ?? 0) < ${failures}) {
    state.readyAttempts = (state.readyAttempts ?? 0) + 1;
    writeFileSync(statePath, JSON.stringify(state));
    emit({ error: { code: "EVE_DOCKER_SANDBOX_INDETERMINATE", message: "The fixture admin socket is not ready.", remediation: "Wait for the fixture listener." } });
    process.exit(${exit});
  }`));
}

async function preparation(fixture: Fixture) {
  const nonce = "b".repeat(32);
  const identity = { projectId: dockerProjectId(fixture.request.projectRoot), environment: fixture.request.environment, name: fixture.request.name, instance: "c".repeat(32) };
  const { root, writer } = await createSandboxJournal(fixture.layout, "preparations", nonce, {
    schemaVersion: 2, target: "docker", status: "intent", operation: "prepare", engineId: ENGINE,
    projectId: identity.projectId, generationId: "preflight-11111111-1111-4111-8111-111111111111", nonce,
  });
  const spec = (await sandboxImageSpecs(fixture.engine, identity, "d".repeat(32), false)).find((image) => image.role === "broker-image")!;
  await sandboxEvidence(writer, "broker-image-intent", { status: "intent", spec });
  const image = await buildSandboxImage(fixture.engine, spec);
  await sandboxEvidence(writer, "broker-image-verified", { status: "verified", receipt: image });
  const ops = sandboxResourceOperations(fixture.engine);
  const volumeSpec = sandboxVolumeSpec({ engineId: ENGINE, identity, role: "helper", birth: "e".repeat(32), probeNonce: nonce });
  await sandboxEvidence(writer, "disk-volume-intent", { status: "intent", generationId: "capacity", spec: volumeSpec });
  const volume = await ops.create(volumeSpec);
  await sandboxEvidence(writer, "disk-volume-created", { status: "created", generationId: "capacity", receipt: volume });
  const helperSpec = sandboxOfflineHelperSpec({ engineId: ENGINE, identity, release: spec.release, imageId: image.id,
    platform: spec.platform, imageEnvNames: image.envNames, probeNonce: nonce, operation: "disk", volume });
  await sandboxEvidence(writer, "disk-helper-intent", { status: "intent", generationId: "capacity", spec: helperSpec });
  const helper = await ops.create(helperSpec);
  await sandboxEvidence(writer, "disk-helper-created", { status: "created", generationId: "capacity", receipt: helper });
  return { root, writer, identity, image, volume, helper, ops };
}

async function removalIntent(prepared: Awaited<ReturnType<typeof preparation>>, key: string, receipt: SandboxResourceReceipt, verified = false) {
  const intent = { version: 1, status: "intent", engineId: ENGINE, subject: receipt };
  if (receipt.spec.kind === "container") {
    const found = await prepared.ops.inspect(receipt);
    for (const step of ["restart-off", "stop"]) {
      await sandboxEvidence(prepared.writer, `${key}-${step}-intent`, intent);
      await sandboxEvidence(prepared.writer, `${key}-${step}-verified`, {
        version: 1, status: "verified", engineId: ENGINE, intentDigest: hash(JSON.stringify(intent)), value: found,
      });
    }
  }
  await sandboxEvidence(prepared.writer, `${key}-remove-intent`, intent);
  if (verified) {
    await prepared.ops.remove(receipt);
    await sandboxEvidence(prepared.writer, `${key}-remove-verified`, {
      version: 1, status: "verified", engineId: ENGINE, intentDigest: hash(JSON.stringify(intent)), value: { absent: true, id: receipt.id, specDigest: receipt.specDigest },
    });
  }
}

function resources(fixture: Fixture) {
  return structuredClone(Object.fromEntries(Object.entries(fixture.objects).map(([kind, objects]) => [kind, [...objects.entries()]])));
}

async function legacyPreparation(fixture: Fixture) {
  const nonce = "f".repeat(32);
  const { root, writer } = await createSandboxJournal(fixture.layout, "preparations", nonce, {
    schemaVersion: 2, target: "docker", status: "intent", operation: "prepare", engineId: ENGINE,
    projectId: dockerProjectId(fixture.request.projectRoot), generationId: "preflight-11111111-1111-4111-8111-111111111111", nonce,
  });
  const postgres = {
    schemaVersion: 1, target: "docker", engineId: ENGINE, nonce, kind: "container", role: "postgres-sidecar",
    name: `eden-eve-probe-${nonce}-postgres-sidecar`, imageId: IMAGE, networkId: "1".repeat(64),
    labels: { "dev.eden.manager": "eden", "dev.eden.schema": "1", "dev.eden.provider": "docker", "dev.eden.role": "probe",
      "dev.eden.probe": nonce, "dev.eden.probe-job": "postgres-sidecar" },
  };
  const packagingNonce = "22222222-2222-4222-8222-222222222222";
  const packaging = {
    schemaVersion: 1, target: "docker", engineId: ENGINE, kind: "container", name: `eden-eve-packaging-${packagingNonce}`, imageId: IMAGE,
    labels: { "eden.eve.generation": GENERATION, "eden.eve.packaging-container-nonce": packagingNonce },
  };
  for (const [key, receipt, id] of [["probe-postgres-sidecar", postgres, "2".repeat(64)], ["packaging-container", packaging, "3".repeat(64)]] as const) {
    await sandboxEvidence(writer, `${key}-intent`, { ...receipt, status: "intent" });
    await sandboxEvidence(writer, `${key}-created`, { ...receipt, status: "created", id });
  }
  return { root, postgres: { ...postgres, id: "2".repeat(64) }, packaging: { ...packaging, id: "3".repeat(64) } };
}

describe("integrated Docker sandbox provider transaction", () => {
  test("refuses a symlinked journal category before creating anything beyond the target", async () => {
    const fixture = await setup();
    const outside = join(fixture.root, "outside");
    await mkdir(outside, { mode: 0o700 });
    await symlink(outside, join(fixture.layout.targetRoot, "preparations"), "dir");
    await expect(createSandboxJournal(fixture.layout, "preparations", "d".repeat(32), { status: "intent" }))
      .rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
    expect(await readdir(outside)).toEqual([]);
    expect(fixture.argv).toEqual([]);
  });

  test("does not publish a journal when its category's target-directory durability cannot be proved", async () => {
    const fixture = await setup();
    seams.syncDeniedPath = fixture.layout.targetRoot;
    await expect(createSandboxJournal(fixture.layout, "preparations", "d".repeat(32), { status: "intent" }))
      .rejects.toThrow("The fixture parent directory cannot be synchronized.");
    expect(await sandboxJournalEntries(fixture.layout, "preparations")).toEqual([]);
    expect(fixture.argv).toEqual([]);
    seams.syncDeniedPath = "";
    const { root } = await createSandboxJournal(fixture.layout, "preparations", "d".repeat(32), { status: "intent" });
    expect(await readSandboxEvidence(fixture.layout, root, "intent.json")).toEqual({ status: "intent" });
  });

  test("round-trips the full private JSON bound and refuses larger evidence before publishing a file or journal", async () => {
    const fixture = await setup();
    const { root, writer } = await createSandboxJournal(fixture.layout, "preparations", "d".repeat(32), { status: "intent" });
    const overhead = Buffer.byteLength(`${JSON.stringify({ data: "" })}\n`);
    const data = { data: "a".repeat(MAX_SANDBOX_EVIDENCE_BYTES - overhead) };
    await sandboxEvidence(writer, "bounded", data);
    expect(await readSandboxEvidence(fixture.layout, root, "bounded.json")).toEqual(data);
    const larger = `${JSON.stringify({ data: `${data.data}a` })}\n`;
    await expect(writer.writeEvidence("oversized.json", larger)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_LIMIT" });
    expect(await readSandboxEvidence(fixture.layout, root, "oversized.json")).toBeUndefined();
    await expect(createSandboxJournal(fixture.layout, "preparations", "e".repeat(32), { data: `${data.data}a` }))
      .rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_LIMIT" });
    expect(await sandboxJournalEntries(fixture.layout, "preparations")).toEqual([root]);
    expect(fixture.argv).toEqual([]);
  });

  test("deploys through real resource env validation with derived broker config and service URL", async () => {
    const fixture = await setup();
    const outcome = await apply(fixture);
    expect(outcome.failure).toBeUndefined();
    expect(outcome.output).toMatchObject({ ok: true, deployment: { status: "deployed", origin: "http://127.0.0.1:43123", sandbox: { provider: "eden-docker", egress: "none" } } });
    const current = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect(current.current?.intent.generationId).toBe(GENERATION);
    const broker = fixture.find("container", current.current!.resources.broker!.id);
    const service = fixture.find("container", current.current!.service!.id);
    const env = (container: typeof broker) => Object.fromEntries(container.Config.Env.map((entry: string) => { const equal = entry.indexOf("="); return [entry.slice(0, equal), entry.slice(equal + 1)]; })) as Record<string, string>;
    const brokerEnv = env(broker);
    const serviceEnv = env(service);
    expect(JSON.parse(brokerEnv.EDEN_SANDBOX_BROKER_CONFIG!)).toEqual(current.current!.resources.broker!.spec.kind === "container" &&
      current.current!.resources.broker!.spec.role === "broker" ? current.current!.resources.broker!.spec.brokerConfig : undefined);
    expect(serviceEnv.EDEN_SANDBOX_BROKER_URL === "http://eden-sandbox-broker:17800").toBe(true);
    expect(/^[a-f0-9]{64}$/u.test(brokerEnv.EDEN_SANDBOX_BROKER_TOKEN!)).toBe(true);
    expect(serviceEnv.EDEN_SANDBOX_BROKER_TOKEN === brokerEnv.EDEN_SANDBOX_BROKER_TOKEN).toBe(true);
    expect(serviceEnv.MODEL_TOKEN === APP_SECRET && serviceEnv.WORKFLOW_POSTGRES_URL === POSTGRES).toBe(true);
    expect(broker.State.Running && service.State.Running).toBe(true);
    expect([broker.HostConfig.RestartPolicy.Name, service.HostConfig.RestartPolicy.Name]).toEqual(["unless-stopped", "unless-stopped"]);
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8"))).toMatchObject({ epoch: 5, admission: "open", reconciled: true });
    const wire = (await readFile(join(fixture.bin, "wire.ndjson"), "utf8")).trim().split("\n").flatMap((line) => (JSON.parse(line) as { args: string[] }).args);
    const transport = [...fixture.argv.flat(), ...wire].join("\n");
    const secrets = [APP_SECRET, POSTGRES, brokerEnv.EDEN_SANDBOX_BROKER_TOKEN!, brokerEnv.EDEN_SANDBOX_BROKER_CONFIG!, serviceEnv.EDEN_SANDBOX_BROKER_URL!];
    expect(secrets.some((secret) => transport.includes(secret) || outcome.serialized.includes(secret) ||
      outcome.serialized.includes(JSON.stringify(secret).slice(1, -1)))).toBe(false);
    const journal = await evidence(fixture.layout.targetRoot);
    expect([APP_SECRET, POSTGRES, brokerEnv.EDEN_SANDBOX_BROKER_TOKEN!].some((secret) => journal.includes(secret))).toBe(false);
    expect((await readdir(fixture.candidate.generationRoot)).sort()).toEqual(expect.arrayContaining(["broker-created.json", "container.json", "deployed.json", "broker-admit-verified.json", "reservation-remove-verified.json"]));
    expect([...fixture.objects.container.values()].map((container) => container.Config.Labels["dev.eden.role"]).sort()).toEqual(["broker", "service"]);
  });

  test("preserves the fenced candidate when CURRENT was written but its promotion readback fails", async () => {
    const fixture = await setup();
    const promote = fixture.writer.promote.bind(fixture.writer);
    fixture.writer.promote = async () => {
      const result = await promote();
      seams.historyUnavailable = true;
      return result;
    };
    await expect(apply(fixture)).rejects.toMatchObject({
      code: "DEPLOY_INDETERMINATE",
      remediation: expect.stringContaining("transaction-driver.mjs destroy"),
    });
    seams.historyUnavailable = false;
    const current = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect(current.current?.intent.generationId).toBe(GENERATION);
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8"))).toMatchObject({ epoch: 4, admission: "fenced", reconciled: true });
    expect([...fixture.objects.container.values()].map((container) => ({
      role: container.Config.Labels["dev.eden.role"], running: container.State.Running, restart: container.HostConfig.RestartPolicy.Name,
    })).sort((a, b) => a.role.localeCompare(b.role))).toEqual([
      { role: "broker", running: true, restart: "no" }, { role: "service", running: true, restart: "no" },
    ]);
    const files = await readdir(fixture.candidate.generationRoot);
    expect(files).toContain("reservation-remove-verified.json");
    expect(files.some((name) => /^(?:failed-|broker-admit|broker-restart|service-restart)/u.test(name))).toBe(false);
  });

  test("keeps the fenced candidate indeterminate when CURRENT is visible but its directory sync failed", async () => {
    const fixture = await setup();
    let denied = 0;
    seams.syncDeniedPath = fixture.layout.targetRoot;
    seams.syncDeniedWhen = () => {
      if (!existsSync(join(fixture.layout.targetRoot, "CURRENT"))) return false;
      denied += 1;
      return true;
    };
    await expect(apply(fixture)).rejects.toMatchObject({
      code: "DEPLOY_INDETERMINATE",
      remediation: expect.stringContaining("transaction-driver.mjs destroy"),
    });
    seams.syncDeniedPath = "";
    seams.syncDeniedWhen = null;
    expect(denied).toBe(1);
    const current = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect(current.current?.intent.generationId).toBe(GENERATION);
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8"))).toMatchObject({ epoch: 4, admission: "fenced", reconciled: true });
    expect([...fixture.objects.container.values()].map((container) => container.Config.Labels["dev.eden.role"]).sort()).toEqual(["broker", "service"]);
    const files = await readdir(fixture.candidate.generationRoot);
    expect(files).toContain("reservation-remove-verified.json");
    expect(files.some((name) => /^(?:broker-admit|broker-restart|service-restart)/u.test(name))).toBe(false);
  });

  test("preserves DEPLOY_INDETERMINATE with both recovery actions when the reservation release also fails", async () => {
    const fixture = await setup();
    const promote = fixture.writer.promote.bind(fixture.writer);
    fixture.writer.promote = async () => {
      await promote();
      seams.historyUnavailable = true;
      return "fixture";
    };
    seams.reservationReleaseRefused = true;
    await expect(apply(fixture)).rejects.toMatchObject({
      code: "DEPLOY_INDETERMINATE",
      message: expect.stringContaining("reservation"),
      remediation: expect.stringContaining("transaction-driver.mjs destroy"),
    });
    seams.historyUnavailable = false;
    seams.reservationReleaseRefused = false;
    const current = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect(current.current?.intent.generationId).toBe(GENERATION);
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8"))).toMatchObject({ admission: "fenced" });
    expect(await readdir(fixture.candidate.generationRoot)).not.toContain("reservation-remove-verified.json");
    expect([...fixture.objects.container.values()].map((container) => container.Config.Labels["dev.eden.role"]).sort()).toEqual(["broker", "reservation", "service"]);
  });

  test("refuses to prove CURRENT cleared when its pointer cannot be read", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    seams.pointerReadErrorCode = join(fixture.layout.targetRoot, "CURRENT");
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN",
      message: "The Docker sandbox CURRENT pointer could not be read; absence is unproved." });
    seams.pointerReadErrorCode = "";
    expect(await sandboxJournalEntries(fixture.layout, "destroys")).toEqual([]);
    const history = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect(history.current?.intent.generationId).toBe(GENERATION);
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8"))).toMatchObject({ admission: "open" });
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
  });

  test("waits for a started replacement broker's admin socket without restarting the quiesced predecessor", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const predecessor = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current!;
    const generation = `docker-${"b".repeat(32)}`;
    await nextGeneration(fixture, generation);
    await delayBrokerAdmin(fixture, 3);
    const outcome = await apply(fixture);
    expect(outcome.failure).toBeUndefined();
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8"))).toMatchObject({ readyAttempts: 3, epoch: 5, admission: "open", reconciled: true });
    expect(fixture.find("container", predecessor.service!.id)).toBeUndefined();
    expect([...fixture.objects.container.values()].map((container) => ({
      role: container.Config.Labels["dev.eden.role"], running: container.State.Running, restart: container.HostConfig.RestartPolicy.Name,
    })).sort((a, b) => a.role.localeCompare(b.role))).toEqual([
      { role: "broker", running: true, restart: "unless-stopped" }, { role: "service", running: true, restart: "unless-stopped" },
    ]);
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current?.intent.generationId).toBe(generation);
  });

  test("ends the broker readiness wait at its bound and leaves the quiesced predecessor stopped, never restarted", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const predecessor = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current!;
    await nextGeneration(fixture, `docker-${"b".repeat(32)}`);
    await delayBrokerAdmin(fixture, Infinity);
    await expect(apply(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("transaction-driver.mjs destroy") });
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8")).readyAttempts).toBeGreaterThanOrEqual(2);
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current?.intent.generationId).toBe(GENERATION);
    expect(fixture.find("container", predecessor.service!.id)).toMatchObject({ State: { Running: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
    expect(fixture.find("container", predecessor.resources.broker!.id)).toBeUndefined();
    expect([...fixture.objects.container.values()].map((container) => container.Config.Labels["dev.eden.role"]).sort()).toEqual(["broker", "service"]);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
  }, 30_000);

  test.each([
    ["migration", "WORLD_MIGRATION_FAILED", "WORKFLOW_POSTGRES_URL"],
    ["canary", "EVE_DOCKER_SANDBOX_PROBE", "compiled sandbox image"],
  ] as const)("reports a failed %s after quiescence with its code, a stopped target, and the fix, rerun and destroy in order, and the rerun deploys", async (stage, code, fix) => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const predecessor = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current!;
    await nextGeneration(fixture, `docker-${"b".repeat(32)}`);
    seams.migrationRefused = stage === "migration";
    seams.canaryRefused = stage === "canary";
    const failure = await apply(fixture).then(() => undefined, (error: EveCliError) => error);
    const lines: string[] = [];
    writeEveDockerResult("deploy", true, (line) => lines.push(line), () => {}, { selectors: fixture.request, error: failure });
    expect(lines).toHaveLength(1);
    const output = JSON.parse(lines[0]!) as { ok: boolean; error: { code: string; message: string; remediation: string } };
    expect(output).toMatchObject({ ok: false, error: { code } });
    expect(output.error.message).toContain("The previous release is stopped and the target is not serving.");
    const steps = [fix, "transaction-driver.mjs deploy --project . --environment preview --name provider-fixture",
      "transaction-driver.mjs destroy --project . --environment preview --name provider-fixture"].map((step) => output.error.remediation.indexOf(step));
    expect(steps.every((index) => index >= 0)).toBe(true);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current?.intent.generationId).toBe(GENERATION);
    expect(fixture.find("container", predecessor.service!.id)).toMatchObject({ State: { Running: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
    expect([...fixture.objects.container.values()].filter((container) => container.Config.Labels["dev.eden.role"] === "broker")).toEqual([]);
    seams.migrationRefused = false;
    seams.canaryRefused = false;
    const rerun = `docker-${"c".repeat(32)}`;
    await nextGeneration(fixture, rerun);
    expect((await apply(fixture)).failure).toBeUndefined();
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current?.intent.generationId).toBe(rerun);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
  }, 30_000);

  test("does not retry an answered broker status failure or promote its candidate", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const predecessor = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current!;
    await nextGeneration(fixture, `docker-${"b".repeat(32)}`);
    await delayBrokerAdmin(fixture, 1, 1);
    const failure = await apply(fixture).then(() => undefined, (error: EveCliError) => error);
    expect(failure).toMatchObject({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE", message: expect.stringContaining("The previous release is stopped and the target is not serving."),
      remediation: expect.stringContaining("transaction-driver.mjs destroy --project . --environment preview --name provider-fixture") });
    expect(failure?.remediation).not.toContain("transaction-driver.mjs deploy");
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8")).readyAttempts).toBe(1);
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current?.intent.generationId).toBe(GENERATION);
    expect(fixture.find("container", predecessor.service!.id)).toMatchObject({ State: { Running: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
  });

  test.each([300, 500])("refuses the %i-variable update that would outgrow the destroy budget before anything changes, keeping the last accepted deployment destroyable", async (count) => {
    const environment = Array.from({ length: count }, (_, index) => `MODEL_${index}_${"A".repeat(240)}=x\n`).join("");
    const fixture = await setup(environment);
    expect((await apply(fixture)).failure).toBeUndefined();
    let accepted = 1;
    let refused: string | undefined;
    for (const digit of ["b", "c", "d", "e", "f", "0", "1", "2"]) {
      const generation = `docker-${digit.repeat(32)}`;
      await nextGeneration(fixture, generation);
      const before = resources(fixture);
      const commands = structuredClone(fixture.argv);
      const broker = await readFile(fixture.brokerPath, "utf8");
      const beforeHistory = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
      const outcome = await apply(fixture).catch((error: unknown) => error);
      if (outcome instanceof Error) {
        expect(outcome).toMatchObject({ code: "EVE_DOCKER_SANDBOX_LIMIT", remediation: expect.stringContaining("do not delete history or ledger entries") });
        expect(resources(fixture)).toEqual(before);
        expect(fixture.argv).toEqual(commands);
        expect(await readFile(fixture.brokerPath, "utf8")).toBe(broker);
        const afterHistory = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
        expect(afterHistory.pointer).toBe(beforeHistory.pointer);
        expect(afterHistory.records.map((record) => record.intent.generationId)).toEqual(beforeHistory.records.map((record) => record.intent.generationId));
        expect(await readdir(join(fixture.layout.generationsRoot, generation))).toEqual([]);
        expect(await sandboxJournalEntries(fixture.layout, "destroys")).toEqual([]);
        refused = generation;
        break;
      }
      expect((outcome as { failure?: unknown }).failure).toBeUndefined();
      accepted += 1;
    }
    expect(refused).toBeDefined();
    expect(accepted).toBeGreaterThanOrEqual(2);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
  }, 90_000);

  test("validates a sealed registries inventory's live session row by its own ledger lineage in a history led by a destroyed none instance", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const first = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current!;
    expect(first.intent.sandbox.egress).toBe("none");
    const image = structuredClone(fixture.find("image", fixture.runtimeImageId));
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    const priorEvidence = await evidence(first.root);
    await nextGeneration(fixture, `docker-${"b".repeat(32)}`, image);
    fixture.candidate = { ...fixture.candidate, dockerSandbox: { ...fixture.candidate.dockerSandbox!, egress: "registries" } };
    seams.retainedWorkspaces = [{ birth: "9".repeat(32), key: "retained-1" }];
    const deployed = await apply(fixture);
    expect(deployed.failure).toBeUndefined();
    const second = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current!;
    expect(second.intent.sandbox.egress).toBe("registries");
    expect(second.intent.instance).not.toBe(first.intent.instance);
    for (const line of (await readFile(join(fixture.bin, "workspaces.ndjson"), "utf8")).trim().split("\n")) {
      const { name, labels } = JSON.parse(line);
      fixture.objects.volume.set(name, { Name: name, Driver: "local", Scope: "local", Options: {}, Labels: labels });
    }
    const sortedFirst = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).records[0]!;
    expect(sortedFirst.intent.sandbox.egress).toBe("none");
    expect(sortedFirst.destroyed).toBe(true);
    seams.clearRefused = true;
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "EVE_DESTROY_POINTER_UNCLEARED" });
    const matchingRoots: string[] = [];
    for (const root of await sandboxJournalEntries(fixture.layout, "destroys")) {
      const intent = JSON.parse(await readFile(join(root, "intent.json"), "utf8"));
      if (intent.identity?.instance === second.intent.instance) matchingRoots.push(root);
    }
    expect(matchingRoots).toHaveLength(1);
    const root = matchingRoots[0]!;
    const sealed = JSON.parse(await readFile(join(root, "inventory.json"), "utf8"));
    expect(sealed.identity.instance).toBe(second.intent.instance);
    expect(sealed.sessions).toHaveLength(1);
    expect(sealed.sessions[0].phase).toBe("ready");
    expect(sealed.sessions[0].volume).toBe("created");
    expect(sealed.sessions[0].worker.proxyBirth).toMatch(/^[a-f0-9]{32}$/u);
    expect(await readFile(join(root, "sessions", `${sealed.sessions[0].hash}.json`), "utf8")).toContain('"volume":"created"');
    seams.clearRefused = false;
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    expect(await readdir(root)).toEqual(expect.arrayContaining(["current-clear-verified.json", "finished.json"]));
    expect(await evidence(first.root)).toBe(priorEvidence);
    expect([...fixture.objects.container.values(), ...fixture.objects.network.values(), ...fixture.objects.volume.values()]).toEqual([]);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
  }, 60_000);

  test("keeps a promoted deployment fenced when its final canary epoch changes before admission", async () => {
    const fixture = await setup();
    const outcome = await apply(fixture, () => {
      const broker = JSON.parse(readFileSync(fixture.brokerPath, "utf8"));
      writeFileSync(fixture.brokerPath, JSON.stringify({ ...broker, epoch: broker.epoch + 1, admission: "fenced" }));
    });
    expect(outcome.result.deployment?.status).toBe("deployed");
    expect(outcome.failure?.code).toBe("CLEANUP_UNVERIFIED");
    expect(outcome.output).toMatchObject({ ok: false, deployment: { status: "deployed" }, error: { code: "CLEANUP_UNVERIFIED", remediation: expect.stringContaining("do not roll back") } });
    expect(outcome.promoted).toEqual([outcome.result]);
    const current = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect(current.current?.intent.generationId).toBe(GENERATION);
    expect(JSON.parse(readFileSync(fixture.brokerPath, "utf8"))).toMatchObject({ epoch: 5, admission: "fenced", reconciled: true });
    const containers = [...fixture.objects.container.values()];
    expect(containers.map((container) => ({ role: container.Config.Labels["dev.eden.role"], running: container.State.Running, restart: container.HostConfig.RestartPolicy.Name }))
      .sort((a, b) => a.role.localeCompare(b.role))).toEqual([{ role: "broker", running: true, restart: "no" }, { role: "service", running: true, restart: "no" }]);
    const files = await readdir(fixture.candidate.generationRoot);
    expect(files).toContain("deployed.json");
    expect(files).toContain("reservation-remove-verified.json");
    expect(files.some((name) => /^(?:broker-admit|broker-restart|service-restart)-/u.test(name))).toBe(false);
    const proof = JSON.parse(await readFile(join(fixture.candidate.generationRoot, "canary-proof.json"), "utf8"));
    expect(proof.epoch).toBe(4);
    expect(outcome.serialized.includes(APP_SECRET) || (await evidence(fixture.layout.targetRoot)).includes(APP_SECRET)).toBe(false);
  });

  test.each([false, true])("destroys a first deploy that stopped at its first fixed-object create without adopting an unreceipted object (unreceipted: %s)", async (unreceipted) => {
    const fixture = await setup();
    const runtime = structuredClone(fixture.find("image", IMAGE));
    seams.appCreateRefused = true;
    seams.unreceiptedApp = unreceipted;
    await expect(apply(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    seams.appCreateRefused = false;
    seams.unreceiptedApp = false;
    const partial = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).records[0]!;
    expect([partial.destroyed, partial.service, Object.keys(partial.resources)]).toEqual([false, undefined, []]);
    expect(partial.images.map((image) => image.spec.role)).toEqual(["worker-image", "broker-image"]);
    const files = await readdir(partial.root);
    expect(files).toContain("app-intent.json");
    expect(files).not.toContain("app-created.json");
    expect([...fixture.objects.container.values(), ...fixture.objects.volume.values()]).toEqual([]);
    expect([...fixture.objects.network.values()]).toHaveLength(unreceipted ? 1 : 0);
    const checks: Parameters<typeof destroySandboxTarget>[0]["checks"] = [];
    const destroy = async () => destroySandboxTarget({ request: { ...fixture.request, command: "destroy" }, engine: fixture.engine,
      history: await readSandboxHistory(fixture.layout, fixture.request, ENGINE), checks, warnings: [] });
    if (unreceipted) {
      const before = resources(fixture);
      const commands = structuredClone(fixture.argv);
      await expect(destroy()).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN", message: "A planned sandbox object exists without a full local creation receipt." });
      expect(resources(fixture)).toEqual(before);
      expect(fixture.argv).toEqual(commands);
      expect(await sandboxJournalEntries(fixture.layout, "destroys")).toEqual([]);
      fixture.objects.network.clear();
    }
    expect(await destroy()).toMatchObject({ command: "eden destroy", ok: true, status: "destroyed", retainedImages: [] });
    expect(checks).toEqual([expect.objectContaining({ id: "DOCKER-OWNERSHIP", status: "passed", message: expect.stringContaining("no ledger was ever created") })]);
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).records.map((record) => record.destroyed)).toEqual([true]);
    expect([IMAGE, ...partial.images.map((image) => image.id)].some((id) => fixture.find("image", id) !== undefined)).toBe(false);
    expect(await destroy()).toMatchObject({ ok: true, status: "absent", retainedImages: [] });
    await nextGeneration(fixture, `docker-${"b".repeat(32)}`, runtime);
    expect((await apply(fixture)).failure).toBeUndefined();
  });

  test.each([false, true])("destroys a first deploy that stopped after its capacity-volume receipt without adopting an unreceipted volume (unreceipted: %s)", async (unreceipted) => {
    const fixture = await setup();
    const runtime = structuredClone(fixture.find("image", IMAGE));
    seams.helperCreateRefused = true;
    seams.helperVolumeRemoveRefused = true;
    await expect(apply(fixture)).rejects.toMatchObject({ code: "CLEANUP_UNVERIFIED", message: "The exact sandbox resource was not verified absent after removal." });
    seams.helperCreateRefused = false;
    seams.helperVolumeRemoveRefused = false;
    const partial = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).records[0]!;
    const [volume] = [...fixture.objects.volume.values()];
    expect([volume.Labels["dev.eden.probe-job"], Object.keys(partial.resources), partial.service]).toEqual(["sandbox-disk-volume", [], undefined]);
    expect([...fixture.objects.container.values(), ...fixture.objects.network.values()]).toEqual([]);
    const files = await readdir(partial.root);
    expect(files).toEqual(expect.arrayContaining(["capacity-volume-intent.json", "capacity-volume-created.json", "capacity-volume-remove-intent.json", "capacity-helper-intent.json"]));
    expect(files).not.toContain("capacity-volume-remove-verified.json");
    expect(files).not.toContain("capacity-helper-created.json");
    if (unreceipted) await unlink(join(partial.root, "capacity-volume-created.json"));
    const checks: Parameters<typeof destroySandboxTarget>[0]["checks"] = [];
    const destroy = async () => destroySandboxTarget({ request: { ...fixture.request, command: "destroy" }, engine: fixture.engine,
      history: await readSandboxHistory(fixture.layout, fixture.request, ENGINE), checks, warnings: [] });
    if (unreceipted) {
      const before = resources(fixture);
      const commands = structuredClone(fixture.argv);
      await expect(destroy()).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN", message: "An auxiliary sandbox object has no full creation receipt." });
      expect(resources(fixture)).toEqual(before);
      expect(fixture.argv).toEqual(commands);
      expect(await sandboxJournalEntries(fixture.layout, "destroys")).toEqual([]);
      fixture.objects.volume.delete(volume.Name);
    }
    expect(await destroy()).toMatchObject({ command: "eden destroy", ok: true, status: "destroyed", retainedImages: [] });
    expect([...fixture.objects.volume.values()]).toEqual([]);
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).records.map((record) => record.destroyed)).toEqual([true]);
    expect(await destroy()).toMatchObject({ ok: true, status: "absent", retainedImages: [] });
    await nextGeneration(fixture, `docker-${"b".repeat(32)}`, runtime);
    expect((await apply(fixture)).failure).toBeUndefined();
  });

  test("refuses an existing reservation without opening a destroy journal and succeeds once it is resolved", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const current = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current!;
    const identity = { projectId: current.intent.projectId, environment: current.intent.environment, name: current.intent.name, instance: current.intent.instance };
    const spec = sandboxReservationSpec({ engineId: ENGINE, identity, release: "f".repeat(32), reservationNonce: "e".repeat(32),
      imageId: IMAGE, platform: "linux/amd64", imageEnvNames: Object.keys(BASE_ENV).sort() });
    const id = "f".repeat(64);
    fixture.objects.container.set(id, { Id: id, Name: `/${spec.name}` });
    const before = resources(fixture);
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "EVE_DEPLOY_BUSY" });
    expect(await sandboxJournalEntries(fixture.layout, "destroys")).toEqual([]);
    expect(resources(fixture)).toEqual(before);
    fixture.objects.container.delete(id);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
  });

  test("retries only the original CURRENT clear after complete target absence", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    seams.clearRefused = true;
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "EVE_DESTROY_POINTER_UNCLEARED" });
    const [root] = await sandboxJournalEntries(fixture.layout, "destroys");
    expect(root).toBeDefined();
    expect(await readdir(root!)).toContain("current-clear-intent.json");
    expect(await readdir(root!)).not.toContain("current-clear-verified.json");
    const history = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect(history.current?.intent.generationId).toBe(GENERATION);
    expect(history.records.every((record) => record.destroyed)).toBe(true);
    expect([...fixture.objects.container.values(), ...fixture.objects.network.values(), ...fixture.objects.volume.values()]).toEqual([]);
    seams.clearRefused = false;
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    expect(await readdir(root!)).toEqual(expect.arrayContaining(["current-clear-verified.json", "finished.json"]));
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).pointer).toBeUndefined();
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
  });

  test("completes the CURRENT clear protocol and its directory sync before finishing a destroy retry", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    seams.syncDeniedPath = fixture.layout.targetRoot;
    seams.syncDeniedWhen = () => !existsSync(join(fixture.layout.targetRoot, "CURRENT"));
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("transaction-driver.mjs destroy") });
    const [root] = await sandboxJournalEntries(fixture.layout, "destroys");
    expect(root).toBeDefined();
    expect(await readdir(root!)).toContain("current-clear-intent.json");
    expect(await readdir(root!)).not.toContain("current-clear-verified.json");
    expect(await readdir(root!)).not.toContain("finished.json");
    let history = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect([history.pointer, history.records.map((record) => record.destroyed)]).toEqual([undefined, [true]]);
    const images = history.records.flatMap((record) => [record.intent.imageId, ...record.images.map((image) => image.id)]);
    const before = resources(fixture);
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("transaction-driver.mjs destroy") });
    expect(await readdir(root!)).not.toContain("finished.json");
    expect(await readdir(root!)).not.toContain("current-clear-verified.json");
    expect(resources(fixture)).toEqual(before);
    expect(images.some((id) => fixture.find("image", id) === undefined)).toBe(false);
    seams.syncDeniedPath = "";
    seams.syncDeniedWhen = null;
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent", retainedImages: [] });
    expect(await readdir(root!)).toEqual(expect.arrayContaining(["current-clear-verified.json", "finished.json"]));
    history = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect([history.pointer, history.records.map((record) => record.destroyed)]).toEqual([undefined, [true]]);
    expect(images.some((id) => fixture.find("image", id) !== undefined)).toBe(false);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent", retainedImages: [] });
  });

  test("requires an existing CURRENT-clear proof to synchronize before finishing a destroy retry", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    seams.clearProofSyncRefused = true;
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    const [root] = await sandboxJournalEntries(fixture.layout, "destroys");
    expect(await readdir(root!)).toContain("current-clear-verified.json");
    expect(await readdir(root!)).not.toContain("finished.json");
    const before = resources(fixture);
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
    expect(await readdir(root!)).not.toContain("finished.json");
    expect(resources(fixture)).toEqual(before);
    seams.clearProofSyncRefused = false;
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
    expect(await readdir(root!)).toContain("finished.json");
  });

  test("refuses a readable but unbound CURRENT-clear proof on a destroy retry", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    seams.clearProofSyncRefused = true;
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    seams.clearProofSyncRefused = false;
    const [root] = await sandboxJournalEntries(fixture.layout, "destroys");
    const path = join(root!, "current-clear-verified.json");
    const proof = await readFile(path, "utf8");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(proof), intentDigest: "f".repeat(64) }));
    const before = resources(fixture);
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
    expect(await readdir(root!)).not.toContain("finished.json");
    expect(resources(fixture)).toEqual(before);
    writeFileSync(path, proof);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
    expect(await readdir(root!)).toContain("finished.json");
  });

  test("reports a failed final CURRENT read as indeterminate after a clear and on its absent-pointer retry", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const failAfterSync = () => {
      seams.syncDeniedPath = fixture.layout.targetRoot;
      seams.syncDeniedWhen = () => {
        if (!existsSync(join(fixture.layout.targetRoot, "CURRENT"))) seams.pointerReadErrorCode = join(fixture.layout.targetRoot, "CURRENT");
        return false;
      };
    };
    failAfterSync();
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("CURRENT") });
    seams.pointerReadErrorCode = ""; seams.syncDeniedPath = ""; seams.syncDeniedWhen = null;
    const [root] = await sandboxJournalEntries(fixture.layout, "destroys");
    expect(await readdir(root!)).not.toContain("finished.json");
    expect(await readdir(root!)).not.toContain("current-clear-verified.json");
    expect(existsSync(join(fixture.layout.targetRoot, "CURRENT"))).toBe(false);
    failAfterSync();
    await expect(destroy(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("CURRENT") });
    seams.pointerReadErrorCode = ""; seams.syncDeniedPath = ""; seams.syncDeniedWhen = null;
    expect(await readdir(root!)).not.toContain("finished.json");
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
  });

  test.each([false, true])("scopes partial fresh-instance destroy to its own ledger evidence (unreceipted birth: %s)", async (unreceipted) => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const first = (await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).current!;
    const image = structuredClone(fixture.find("image", fixture.runtimeImageId));
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    const priorEvidence = await evidence(first.root);
    await nextGeneration(fixture, `docker-${"b".repeat(32)}`, image);
    seams.ledgerCreateRefused = true;
    seams.unreceiptedLedger = unreceipted;
    await expect(apply(fixture)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    seams.ledgerCreateRefused = false;
    const interrupted = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    const partial = interrupted.records.find((record) => !record.destroyed)!;
    expect(partial.intent.instance).not.toBe(first.intent.instance);
    expect(interrupted.pointer).toBeUndefined();
    expect(Object.keys(partial.resources).sort()).toEqual(["app", "control"]);
    expect(await readdir(partial.root)).toContain("ledger-intent.json");
    expect(await readdir(partial.root)).not.toContain("ledger-created.json");
    if (unreceipted) {
      const before = resources(fixture);
      const commands = structuredClone(fixture.argv);
      const journal = await evidence(fixture.layout.targetRoot);
      await expect(destroy(fixture)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
      expect(resources(fixture)).toEqual(before);
      expect(fixture.argv).toEqual(commands);
      expect(await evidence(fixture.layout.targetRoot)).toBe(journal);
      expect(await evidence(first.root)).toBe(priorEvidence);
      expect(await sandboxJournalEntries(fixture.layout, "destroys")).toHaveLength(1);
      return;
    }
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    expect(await evidence(first.root)).toBe(priorEvidence);
    expect([...fixture.objects.container.values(), ...fixture.objects.network.values(), ...fixture.objects.volume.values()]).toEqual([]);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
    expect(await evidence(first.root)).toBe(priorEvidence);
  });

  test.each([true, false])("seals an interrupted destroy tail without borrowing a later instance's resources (repeat first: %s)", async (repeatFirst) => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const nextImage = structuredClone(fixture.find("image", IMAGE));
    seams.retirementUnavailable = true;
    await expect(destroy(fixture)).rejects.toThrow("The fixture image read is unavailable.");
    const [root] = await sandboxJournalEntries(fixture.layout, "destroys");
    expect(await readdir(root!)).not.toContain("finished.json");
    expect((await readSandboxHistory(fixture.layout, fixture.request, ENGINE)).pointer).toBeUndefined();
    seams.retirementUnavailable = false;
    if (repeatFirst) {
      expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
      expect(JSON.parse(await readFile(join(root!, "finished.json"), "utf8"))).toMatchObject({ status: "destroyed" });
    }
    const generationId = `docker-${"b".repeat(32)}`;
    const generationRoot = join(fixture.layout.generationsRoot, generationId);
    await mkdir(generationRoot, { mode: 0o700 });
    fixture.candidate = { ...fixture.candidate, generationId, generationRoot };
    fixture.writer = sandboxGenerationWriter(fixture.layout, generationRoot);
    fixture.runtimeImageId = `sha256:${hash("next-runtime-image")}`;
    fixture.objects.image.set(fixture.runtimeImageId, { ...nextImage, Id: fixture.runtimeImageId,
      Config: { ...nextImage.Config, Labels: { "eden.eve.generation": generationId } } });
    expect((await apply(fixture)).failure).toBeUndefined();
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "destroyed" });
    expect(JSON.parse(await readFile(join(root!, "finished.json"), "utf8"))).toMatchObject({ status: "destroyed" });
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent" });
  });

  test("retires exact unshared runtime and helper images on repeat destroy while reporting a shared helper", async () => {
    const fixture = await setup();
    expect((await apply(fixture)).failure).toBeUndefined();
    const deployed = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    const record = deployed.current!;
    const shared = record.images.find((image) => image.spec.role === "worker-image")!;
    const retired = record.images.find((image) => image.spec.role === "broker-image")!;
    fixture.find("image", shared.id).RepoTags.push("provider-fixture/shared-worker:latest");
    const retained = structuredClone(fixture.find("image", shared.id));
    const unrelatedId = `sha256:${hash("unrelated-repeat-destroy-image")}`;
    const unrelated = { ...structuredClone(fixture.find("image", IMAGE)), Id: unrelatedId, RepoTags: ["provider-fixture/unrelated:latest"],
      Config: { ...structuredClone(fixture.find("image", IMAGE).Config), Labels: { "eden.eve.generation": "unrelated" } } };
    fixture.objects.image.set(unrelatedId, unrelated);
    const identity = { projectId: record.intent.projectId, environment: record.intent.environment, name: record.intent.name, instance: record.intent.instance };
    const ops = sandboxResourceOperations(fixture.engine);
    seams.retirementUnavailable = true;
    await expect(destroy(fixture)).rejects.toThrow("The fixture image read is unavailable.");
    seams.retirementUnavailable = false;
    const [root] = await sandboxJournalEntries(fixture.layout, "destroys");
    expect(root).toBeDefined();
    expect(await readdir(root!)).not.toContain("finished.json");
    const sealed = JSON.parse(await readFile(join(root!, "inventory.json"), "utf8"));
    const fixed = [record.service, ...Object.values(record.resources)].filter((receipt): receipt is SandboxResourceReceipt => receipt !== undefined);
    expect(sealed).toMatchObject({ identity, mutation: sealed.mutation, pointer: deployed.pointer, generations: [record.intent.generationId], sessions: [] });
    expect(sealed.snapshotDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(sealed.fixed.map((receipt: SandboxResourceReceipt) => `${receipt.spec.kind}:${receipt.spec.name}`).sort())
      .toEqual(fixed.map((receipt) => `${receipt.spec.kind}:${receipt.spec.name}`).sort());
    const snapshot = await readFile(join(root!, "ledger-snapshot.ndjson"));
    const rows = snapshot.toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(rows.at(-1)).toEqual({ type: "complete", records: 2 });
    expect(rows.filter((row) => row.type === "session").map((row) => [row.row.phase, row.row.volume, row.row.worker.stage]))
      .toEqual([["ended", "removed", "removed"], ["ended", "removed", "removed"]]);
    expect(createHash("sha256").update(snapshot).digest("hex")).toBe(sealed.snapshotDigest);
    const history = await readSandboxHistory(fixture.layout, fixture.request, ENGINE);
    expect(history.pointer).toBeUndefined();
    expect(history.records.map((value) => value.destroyed)).toEqual([true]);
    expect(await ops.inventory(identity)).toEqual({ containers: [], networks: [], volumes: [] });
    expect([record.intent.imageId, ...record.images.map((image) => image.id)].every((id) => fixture.find("image", id) !== undefined)).toBe(true);
    expect(await destroy(fixture)).toMatchObject({ command: "eden destroy", ok: true, status: "absent", retainedImages: [{ id: shared.id, reason: "shared" }] });
    expect(JSON.parse(await readFile(join(root!, "finished.json"), "utf8"))).toMatchObject({ status: "destroyed", mutation: sealed.mutation });
    const files = await evidence(fixture.layout.targetRoot);
    expect(fixture.find("image", record.intent.imageId)).toBeUndefined();
    expect(fixture.find("image", retired.id)).toBeUndefined();
    expect(fixture.find("image", shared.id)).toEqual(retained);
    expect(fixture.find("image", unrelatedId)).toEqual(unrelated);
    expect([...fixture.objects.image.keys()].sort()).toEqual([shared.id, unrelatedId].sort());
    expect(await evidence(fixture.layout.targetRoot)).toBe(files);
    expect(await destroy(fixture)).toMatchObject({ ok: true, status: "absent", retainedImages: [{ id: shared.id, reason: "shared" }] });
    expect(await ops.inventory(identity)).toEqual({ containers: [], networks: [], volumes: [] });
  });
});

describe("interrupted Docker sandbox preparation", () => {
  test.each(["helper and volume", "volume after helper removal"])("refuses a live %s without recovery, then removes only the receipted preparation", async (stage) => {
    const fixture = await setup();
    const untouched = resources(fixture);
    const prepared = await preparation(fixture);
    if (stage === "volume after helper removal") {
      await removalIntent(prepared, "disk-helper", prepared.helper);
      await prepared.ops.remove(prepared.helper);
    }
    const before = resources(fixture);
    const files = await evidence(prepared.root);
    const commands = structuredClone(fixture.argv);
    await expect(checkSandboxPreparations({ request: fixture.request, engine: fixture.engine, recover: false })).rejects.toMatchObject({
      code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("transaction-driver.mjs destroy"),
    });
    expect(resources(fixture)).toEqual(before);
    expect(await evidence(prepared.root)).toBe(files);
    expect(fixture.argv).toEqual(commands);
    expect(await checkSandboxPreparations({ request: fixture.request, engine: fixture.engine, recover: true })).toMatchObject({
      identity: prepared.identity, removed: true, retainedImages: [],
    });
    expect(await prepared.ops.inspect(prepared.helper)).toBeUndefined();
    expect(await prepared.ops.inspect(prepared.volume)).toBeUndefined();
    expect(fixture.find("image", prepared.image.id)).toBeUndefined();
    expect(resources(fixture)).toEqual(untouched);
    expect((await readdir(prepared.root)).sort()).toEqual(expect.arrayContaining(["disk-helper-created.json", "disk-volume-created.json", "disk-helper-remove-verified.json", "disk-volume-remove-verified.json"]));
    expect(await checkSandboxPreparations({ request: fixture.request, engine: fixture.engine, recover: true })).toMatchObject({ removed: false, retainedImages: [] });
  });

  test.each([
    { key: "disk-helper", recover: false }, { key: "disk-helper", recover: true },
    { key: "disk-volume", recover: false }, { key: "disk-volume", recover: true },
  ])("does not adopt an unreceipted same-name $key when recover=$recover", async ({ key, recover }) => {
    const fixture = await setup();
    const prepared = await preparation(fixture);
    await unlink(join(prepared.root, `${key}-created.json`));
    const before = resources(fixture);
    const files = await evidence(prepared.root);
    const commands = structuredClone(fixture.argv);
    await expect(checkSandboxPreparations({ request: fixture.request, engine: fixture.engine, recover })).rejects.toMatchObject({
      code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("transaction-driver.mjs destroy"),
    });
    expect(resources(fixture)).toEqual(before);
    expect(await evidence(prepared.root)).toBe(files);
    expect(fixture.argv).toEqual(commands);
  });

  test.each(["disk-helper", "disk-volume"])("does not replay a retained pending %s deletion", async (key) => {
    const fixture = await setup();
    const prepared = await preparation(fixture);
    if (key === "disk-volume") {
      await removalIntent(prepared, "disk-helper", prepared.helper, true);
    }
    await removalIntent(prepared, key, key === "disk-helper" ? prepared.helper : prepared.volume);
    const before = resources(fixture);
    const files = await evidence(prepared.root);
    const commands = structuredClone(fixture.argv);
    await expect(checkSandboxPreparations({ request: fixture.request, engine: fixture.engine, recover: true })).rejects.toMatchObject({
      code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("transaction-driver.mjs destroy"),
    });
    expect(resources(fixture)).toEqual(before);
    expect(await evidence(prepared.root)).toBe(files);
    expect(fixture.argv).toEqual(commands);
  });

  test("destroys a preparation-only target and reports it absent on a repeat", async () => {
    const fixture = await setup();
    const untouched = resources(fixture);
    const prepared = await preparation(fixture);
    const destroy = () => destroySandboxTarget({ request: { ...fixture.request, command: "destroy" }, engine: fixture.engine,
      history: { records: [], current: undefined, pointer: undefined }, checks: [], warnings: [] });
    expect(await destroy()).toMatchObject({ command: "eden destroy", ok: true, status: "destroyed", retainedImages: [] });
    expect(await prepared.ops.inspect(prepared.helper)).toBeUndefined();
    expect(await prepared.ops.inspect(prepared.volume)).toBeUndefined();
    expect(fixture.find("image", prepared.image.id)).toBeUndefined();
    expect(resources(fixture)).toEqual(untouched);
    expect(await destroy()).toMatchObject({ command: "eden destroy", ok: true, status: "absent", retainedImages: [] });
  });

  test.each(["postgres", "packaging"] as const)("quarantines a surviving receipted %s container by either its name or full ID", async (role) => {
    for (const reference of ["name", "id"]) {
      const fixture = await setup();
      const prepared = await legacyPreparation(fixture);
      const receipt = prepared[role];
      const id = reference === "id" ? receipt.id : hash(`replacement-${receipt.name}`);
      const name = reference === "name" ? receipt.name : `${receipt.name}-renamed`;
      fixture.objects.container.set(id, { Id: id, Name: `/${name}`, Image: receipt.imageId, Config: { Labels: receipt.labels },
        State: { Running: true, ExitCode: 0 }, HostConfig: { RestartPolicy: { Name: "no" } }, Mounts: [] });
      const before = resources(fixture);
      const files = await evidence(prepared.root);
      const commands = structuredClone(fixture.argv);
      for (const recover of [false, true]) {
        await expect(checkSandboxPreparations({ request: fixture.request, engine: fixture.engine, recover })).rejects.toMatchObject({
          code: "DEPLOY_INDETERMINATE", remediation: expect.stringContaining("transaction-driver.mjs destroy"),
        });
        expect(resources(fixture)).toEqual(before);
        expect(await evidence(prepared.root)).toBe(files);
        expect(fixture.argv).toEqual(commands);
      }
    }
  });

  test("accepts receipted Postgres and packaging preparations only after both names and full IDs are absent", async () => {
    const fixture = await setup();
    const prepared = await legacyPreparation(fixture);
    const before = resources(fixture);
    const files = await evidence(prepared.root);
    const commands = structuredClone(fixture.argv);
    for (const recover of [false, true]) {
      expect(await checkSandboxPreparations({ request: fixture.request, engine: fixture.engine, recover })).toEqual({ removed: false, retainedImages: [] });
      expect(resources(fixture)).toEqual(before);
      expect(await evidence(prepared.root)).toBe(files);
      expect(fixture.argv).toEqual(commands);
    }
  });
});

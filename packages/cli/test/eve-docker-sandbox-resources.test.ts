import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DockerEngine } from "../src/eve-docker-engine.js";
import {
  SANDBOX_NODE_PIN,
  SANDBOX_PROXY_ENV_NAMES,
  buildSandboxImage,
  inspectSandboxImage,
  retireSandboxImage,
  sandboxBrokerSpec,
  sandboxGatewayHelperSpec,
  sandboxImageSpecs,
  sandboxNativePlatform,
  sandboxNetworkSpec,
  sandboxOfflineHelperSpec,
  sandboxProxySpec,
  sandboxResourceOperations,
  sandboxServiceSpec,
  sandboxSpecDigest,
  sandboxVolumeSpec,
  validateSandboxImageReceipt,
  validateSandboxResourceReceipt,
  validateSandboxResourceSpec,
  type SandboxImageSpec,
} from "../src/eve-docker-sandbox-resources.js";

const identity = { projectId: "a".repeat(64), environment: "preview" as const, name: "eden-sbx-eden-58-resources", instance: "1".repeat(32) };
const release = "2".repeat(32);
const base = { engineId: "engine-eden-sbx-EDEN-58", identity };
const imageId = `sha256:${"3".repeat(64)}`;
const serviceImageId = `sha256:${"4".repeat(64)}`;
const proxyImageId = `sha256:${"5".repeat(64)}`;
const workerImageId = `sha256:${"6".repeat(64)}`;
const env = { NODE_VERSION: "24.22.3", PATH: "/usr/local/bin", YARN_VERSION: "1.22.22" };
const brokerEntry = ["/usr/bin/flock", "--nonblock", "--no-fork", "/var/lib/eden-sandbox/.writer.lock", "/usr/local/bin/node", "/opt/eden-sandbox/broker.mjs"];
const serviceEntry = ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"];
const id = (n: number) => n.toString(16).padStart(64, "0");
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

function fakeEngine() {
  let serial = 100;
  const objects = { container: new Map<string, any>(), network: new Map<string, any>(), volume: new Map<string, any>(), image: new Map<string, any>() };
  const commands: { args: readonly string[]; values: Readonly<Record<string, string>> }[] = [];
  let lost = "";
  let build: (() => Promise<void>) | undefined;
  const find = (kind: keyof typeof objects, reference: string) => [...objects[kind].values()].find((item) => item.Id === reference || item.Name?.replace(/^\//u, "") === reference || item.tag === reference);
  for (const [key, entrypoint, user] of [[imageId, brokerEntry, ""], [serviceImageId, serviceEntry, ""], [proxyImageId, ["node", "/opt/eden-egress/proxy.mjs"], "1000:1000"]] as const) {
    objects.image.set(key, { Id: key, RepoTags: null, RepoDigests: null, Os: "linux", Architecture: "arm64", Config: { Env: Object.entries(env).map(([key, value]) => `${key}=${value}`), Labels: {}, Entrypoint: entrypoint, Cmd: null, User: user, WorkingDir: "" } });
  }
  const engine: DockerEngine = {
    id: base.engineId,
    socket: "unix:///eden-sbx-EDEN-58/docker.sock",
    assertPinned: vi.fn(async () => {}),
    async inspect<T>(kind: keyof typeof objects, reference: string, fields: readonly string[]): Promise<T | undefined> {
      if (kind === "image" && build !== undefined) await build();
      const item = find(kind, reference);
      return item === undefined ? undefined : fields.map((field) => templateValue(item, fields, field)) as T;
    },
    async read(args) {
      if (args[0] === "info") return '"aarch64"';
      if (args[1] === "inspect") {
        const item = find(args[0] as keyof typeof objects, args.at(-1)!);
        if (item === undefined) throw new Error("missing");
        const format = valueFor(args, "--format")!;
        const wanted = [...format.matchAll(/0\) "([A-Za-z_][A-Za-z0-9_]*)"/gu)].map((match) => match[1]);
        if (wanted.length > 0) return item.Config.Env.filter((entry: string) => wanted.includes(entry.split("=")[0])).map((entry: string) => JSON.stringify(entry)).join("\n");
        return item.Config.Env.map((entry: string) => entry.split("=")[0]).sort().join("\n");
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
      commands.push({ args: [...args], values });
      let result = "";
      const labels = Object.fromEntries(valuesFor(args, "--label").map((entry) => { const split = entry.indexOf("="); return [entry.slice(0, split), entry.slice(split + 1)]; }));
      if (args[0] === "network" && args[1] === "create") {
        result = id(serial++);
        objects.network.set(result, { Id: result, Name: args.at(-1), Driver: "bridge", Scope: "local", Internal: args.includes("--internal"), Attachable: false, Ingress: false, EnableIPv6: false, Options: {}, Labels: labels });
      } else if (args[0] === "volume" && args[1] === "create") {
        result = args.at(-1)!;
        objects.volume.set(result, { Name: result, Driver: "local", Scope: "local", Options: {}, Labels: labels });
      } else if (args[0] === "create") {
        result = id(serial++);
        const name = valueFor(args, "--name")!;
        const imageIndex = args.findIndex((arg) => arg.startsWith("sha256:"));
        const image = find("image", args[imageIndex]!);
        const mode = valueFor(args, "--network")!;
        const network = find("network", mode);
        const mounts = valuesFor(args, "--mount").map((entry) => Object.fromEntries(entry.split(",").map((part) => { const split = part.indexOf("="); return split === -1 ? [part, true] : [part.slice(0, split), part.slice(split + 1)]; })));
        // The CLI keeps a bare `NAME` when its environment lacks the variable; the daemon lets it replace an image entry.
        const envList = [...image.Config.Env];
        for (const name of valuesFor(args, "--env")) {
          const existing = envList.findIndex((entry: string) => entry.split("=")[0] === name);
          if (existing !== -1) envList.splice(existing, 1);
          envList.push(Object.hasOwn(values, name) ? `${name}=${values[name]}` : name);
        }
        const binding = valueFor(args, "--publish");
        const port = binding === undefined ? {} : { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: binding.split(":")[1] }] };
        objects.container.set(result, {
          Id: result, Name: `/${name}`, Image: image.Id, State: { Running: false, ExitCode: 0 },
          Config: { Labels: { ...image.Config.Labels, ...labels }, Env: envList,
            Entrypoint: valueFor(args, "--entrypoint") === undefined ? image.Config.Entrypoint : [valueFor(args, "--entrypoint")],
            Cmd: imageIndex === args.length - 1 ? image.Config.Cmd : args.slice(imageIndex + 1), User: valueFor(args, "--user") ?? image.Config.User, WorkingDir: image.Config.WorkingDir,
            ...(valueFor(args, "--stop-timeout") === undefined ? {} : { StopTimeout: Number(valueFor(args, "--stop-timeout")) }) },
          Mounts: mounts.map((mount) => mount.type === "volume" ? { Type: "volume", Name: mount.src, Driver: "local", Destination: mount.dst, RW: !mount.readonly } :
            { Type: "bind", Source: mount.src, Destination: mount.dst, RW: true }),
          HostConfig: { RestartPolicy: { Name: "no" }, ...(mounts.length === 0 ? {} : { Mounts: mounts.map((mount) => ({ Type: mount.type, Source: mount.src, Target: mount.dst,
            ...(mount.readonly ? { ReadOnly: true } : {}), ...(mount["volume-nocopy"] ? { VolumeOptions: { NoCopy: true } } : {}) })) }),
            NetworkMode: mode, PortBindings: port, Privileged: false, Devices: [], DeviceRequests: [], PidMode: "", ReadonlyRootfs: args.includes("--read-only"),
            CapAdd: [], CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Binds: [], VolumesFrom: [], ExtraHosts: valuesFor(args, "--add-host"),
            PublishAllPorts: false, IpcMode: "private", CgroupnsMode: "private", NanoCpus: 0, Memory: 0, MemorySwap: 0, PidsLimit: null },
          NetworkSettings: { Networks: { [network?.Name ?? mode]: { NetworkID: network?.Id ?? "", Aliases: network === undefined ? [] : [name, result.slice(0, 12), ...valuesFor(args, "--network-alias")] } }, Ports: port },
        });
      } else if (args[0] === "start" || args[0] === "stop") {
        find("container", args.at(-1)!).State.Running = args[0] === "start";
      } else if (args[0] === "update") find("container", args.at(-1)!).HostConfig.RestartPolicy.Name = valueFor(args, "--restart");
      else if (args[0] === "network" && args[1] === "connect") {
        const network = find("network", args[2]!);
        find("container", args[3]!).NetworkSettings.Networks[network.Name] = { NetworkID: network.Id, Aliases: [] };
      } else if (args[0] === "rm") objects.container.delete(args.at(-1)!);
      else if (args[1] === "rm") {
        const kind = args[0] as "network" | "volume" | "image";
        const item = find(kind, args.at(-1)!.replace(/:latest$/u, ""));
        if (item !== undefined) objects[kind].delete(kind === "volume" ? item.Name : item.Id);
      }
      if (lost === args.slice(0, args[0] === "volume" || args[0] === "network" ? 2 : 1).join(" ")) throw new Error("synthetic-secret-lost-reply");
      return result;
    },
  };
  return { engine, objects, commands, find, loseReply: (command: string) => { lost = command; }, onBuild: (callback: () => Promise<void>) => { build = callback; } };
}

async function topology(fake = fakeEngine()) {
  const ops = sandboxResourceOperations(fake.engine);
  const app = await ops.create(sandboxNetworkSpec({ ...base, role: "app" }));
  const control = await ops.create(sandboxNetworkSpec({ ...base, role: "control", birth: "7".repeat(32) }));
  const ledger = await ops.create(sandboxVolumeSpec({ ...base, role: "ledger", birth: "8".repeat(32) }));
  const common = { ...base, release, imageId, platform: "linux/arm64" as const, imageEnvNames: Object.keys(env).sort() };
  const config = { version: 1 as const, ...identity, engineId: base.engineId, egress: "none" as const, workerImageId, proxyIpc: null };
  return { ...fake, ops, app, control, ledger, common, config };
}

const scratch: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe("exact sandbox resource operations", () => {
  it("returns inspect-proved, serializable receipts and never adopts an existing object", async () => {
    const state = await topology();
    expect(validateSandboxResourceReceipt(JSON.parse(JSON.stringify(state.control)))).toEqual(state.control);
    expect(state.control.spec.labels["dev.eden.role"]).toBe("control");
    expect(state.objects.network.get(state.control.id).Internal).toBe(true);
    await expect(state.ops.create(state.control.spec)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
    expect(state.commands.filter((entry) => entry.args[0] === "network")).toHaveLength(2);
    await expect(state.ops.inspect({ ...state.control, id: id(999) })).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
  });

  it("rejects unknown fields, roles, names, labels and receipt digests", async () => {
    const state = await topology();
    for (const altered of [{ ...state.control.spec, kind: "container" }, { ...state.control.spec, role: "worker" }, { ...state.control.spec, name: "foreign" },
      { ...state.control.spec, token: "synthetic-secret" }, { ...state.control.spec, labels: { ...state.control.spec.labels, "dev.eden.extra": "x" } }]) {
      expect(() => validateSandboxResourceSpec(altered)).toThrow();
    }
    expect(() => validateSandboxResourceReceipt({ ...state.control, specDigest: "0".repeat(64) })).toThrow();
    expect(() => validateSandboxResourceSpec(state.control.spec, { ...base, engineId: "other-engine" })).toThrow();
  });

  it("passes only environment names, pins the actual daemon bind and classifies lost replies by reads", async () => {
    const state = await topology();
    const spec = sandboxBrokerSpec({ ...state.common, control: state.control, ledger: state.ledger, config: state.config });
    const receipt = await state.ops.create(spec, { EDEN_SANDBOX_BROKER_TOKEN: "9".repeat(64) });
    const argv = state.commands.at(-1)!.args;
    expect(argv).toContain("type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock");
    expect(argv.join(" ")).not.toContain(state.engine.socket);
    expect(argv.join(" ")).not.toContain("9".repeat(64));
    expect(valuesFor(argv, "--env")).toEqual(expect.arrayContaining(SANDBOX_PROXY_ENV_NAMES));
    state.loseReply("start");
    const running = await state.ops.start(receipt);
    expect(running.state?.running).toBe(true);
    expect(state.commands.filter((entry) => entry.args[0] === "start")).toHaveLength(1);
    const restart = await state.ops.setRestart(running, "unless-stopped");
    await expect(state.ops.stop(restart)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
    const disabled = await state.ops.setRestart(restart, "no");
    const stopped = await state.ops.stop(disabled);
    state.loseReply("rm");
    await state.ops.remove(stopped);
    expect(await state.ops.inspect(stopped)).toBeUndefined();
    expect(state.commands.filter((entry) => entry.args[0] === "rm")).toHaveLength(1);
  });

  it("quarantines a lost create and never replays it or returns an uninspected receipt", async () => {
    const fake = fakeEngine();
    const spec = sandboxNetworkSpec({ ...base, role: "control", birth: "7".repeat(32) });
    fake.loseReply("network create");
    const ops = sandboxResourceOperations(fake.engine);
    await expect(ops.create(spec)).rejects.toThrow();
    await expect(ops.create(spec)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
    expect(fake.commands).toHaveLength(1);
    const other = fakeEngine();
    const original = other.engine.inspect.bind(other.engine);
    other.engine.inspect = async (kind, name, fields) => {
      const result = await original(kind, name, fields);
      if (result !== undefined && kind === "network") other.objects.network.values().next().value.Internal = false;
      return result;
    };
    await expect(sandboxResourceOperations(other.engine).create(spec)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
  });

  it("attaches only the exact app/control networks before service start and has no sandbox mounts", async () => {
    const state = await topology();
    const spec = sandboxServiceSpec({ ...state.common, imageId: serviceImageId, generationId: `docker-${release}`, databaseFingerprint: "b".repeat(64),
      port: 37818, envNames: ["WORKFLOW_POSTGRES_URL", "MODEL_KEY"], app: state.app, control: state.control });
    let receipt = await state.ops.create(spec, { EDEN_SANDBOX_BROKER_TOKEN: "9".repeat(64), WORKFLOW_POSTGRES_URL: "postgres://synthetic-secret", MODEL_KEY: "synthetic-model-secret" });
    expect(state.find("container", receipt.id).Mounts).toEqual([]);
    await expect(state.ops.start(receipt)).rejects.toThrow();
    await expect(state.ops.connect(receipt, id(999))).rejects.toThrow();
    receipt = await state.ops.connect(receipt, state.control.id);
    receipt = await state.ops.start(receipt);
    expect(receipt.state?.networkIds).toEqual([state.app.id, state.control.id].sort());
    expect(state.commands.flatMap((entry) => entry.args).join(" ")).not.toContain("synthetic-secret");
    expect(state.find("container", receipt.id).NetworkSettings.Ports).toEqual({ "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "37818" }] });
    state.find("container", receipt.id).NetworkSettings.Networks.foreign = { NetworkID: id(999) };
    await expect(state.ops.inspect(receipt)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
  });

  it("gives the service Eve's 30-second stop timeout, stops it with that timeout, and refuses a service without it", async () => {
    const state = await topology();
    const spec = sandboxServiceSpec({ ...state.common, imageId: serviceImageId, generationId: `docker-${release}`, databaseFingerprint: "b".repeat(64),
      port: 37818, envNames: [], app: state.app, control: state.control });
    let receipt = await state.ops.create(spec, { EDEN_SANDBOX_BROKER_TOKEN: "9".repeat(64) });
    expect(state.find("container", receipt.id).Config.StopTimeout).toBe(30);
    receipt = await state.ops.connect(receipt, state.control.id);
    receipt = await state.ops.start(receipt);
    await state.ops.stop(receipt);
    expect(state.commands.filter((entry) => entry.args[0] === "stop").map((entry) => entry.args)).toEqual([["stop", receipt.id]]);
    delete state.find("container", receipt.id).Config.StopTimeout;
    await expect(state.ops.inspect(receipt)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
  });

  it("counts stopped consumers and refuses foreign consumers and name reuse before removal", async () => {
    const state = await topology();
    const broker = await state.ops.create(sandboxBrokerSpec({ ...state.common, control: state.control, ledger: state.ledger, config: state.config }), { EDEN_SANDBOX_BROKER_TOKEN: "9".repeat(64) });
    expect(await state.ops.consumers(state.ledger)).toEqual([{ id: broker.id, name: broker.spec.name, running: false }]);
    await expect(state.ops.remove(state.ledger)).rejects.toThrow();
    await expect(state.ops.remove(state.control)).rejects.toThrow();
    await state.ops.remove(broker);
    await state.ops.remove(state.ledger);
    expect(await state.ops.inspect(state.ledger)).toBeUndefined();
    state.objects.network.get(state.control.id).Id = id(999);
    await expect(state.ops.remove(state.control)).rejects.toThrow();
    expect(state.commands.filter((entry) => entry.args[1] === "rm" && entry.args[0] === "network")).toEqual([]);
  });

  it("reports unknown exact-name-prefix objects even when their ownership labels are missing", async () => {
    const state = await topology();
    const spec = sandboxBrokerSpec({ ...state.common, control: state.control, ledger: state.ledger, config: state.config });
    const broker = await state.ops.create(spec, { EDEN_SANDBOX_BROKER_TOKEN: "9".repeat(64) });
    state.find("container", broker.id).Config.Labels = {};
    expect((await state.ops.inventory(identity)).containers).toContain(broker.id);
    await expect(state.ops.remove(broker)).rejects.toThrow();
    expect(state.commands.some((command) => command.args[0] === "rm")).toBe(false);
  });

  it("seals broker/proxy/helper environments and keeps the offline ledger read-only with NoCopy", async () => {
    const state = await topology();
    state.objects.image.get(imageId).Config.Labels = { ...state.ledger.spec.labels, "dev.eden.role": "broker-image", "dev.eden.release": release };
    delete state.objects.image.get(imageId).Config.Labels["dev.eden.birth"];
    const network = await state.ops.create(sandboxNetworkSpec({ ...base, role: "egress", birth: "c".repeat(32) }));
    const ipc = await state.ops.create(sandboxVolumeSpec({ ...base, role: "proxy-ipc", birth: "d".repeat(32) }));
    const proxy = await state.ops.create(sandboxProxySpec({ ...state.common, imageId: proxyImageId, egress: "registries", network, ipc }));
    expect(state.find("container", proxy.id).Config.User).toBe("1000:1000");
    const helper = sandboxOfflineHelperSpec({ ...state.common, probeNonce: "e".repeat(32), operation: "inventory", volume: state.ledger });
    const receipt = await state.ops.create(helper);
    expect(state.find("container", receipt.id).HostConfig.NetworkMode).toBe("none");
    expect(state.find("container", receipt.id).HostConfig.Mounts[0]).toMatchObject({ Type: "volume", ReadOnly: true, VolumeOptions: { NoCopy: true } });
    await expect(state.ops.create({ ...helper, envNames: ["MODEL_KEY"] } as any, { MODEL_KEY: "synthetic-secret" })).rejects.toThrow();
    const actual = state.find("container", receipt.id);
    actual.Config.Env.push("EDEN_SANDBOX_BROKER_TOKEN=synthetic-secret");
    await expect(state.ops.inspect(receipt)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
  });

  it("limits host networking to the socket-free nonce witness and leaves values out of its spec", async () => {
    const state = await topology();
    const spec = sandboxGatewayHelperSpec({ ...state.common, probeNonce: "f".repeat(32) });
    const receipt = await state.ops.create(spec, { EDEN_SANDBOX_WITNESS_ADDRESS: "172.18.0.1", EDEN_SANDBOX_WITNESS_NONCE: "a".repeat(64) });
    expect(state.find("container", receipt.id)).toMatchObject({ Mounts: [], Config: { User: "1000:1000", Cmd: ["/opt/eden-sandbox/gateway.mjs"] }, HostConfig: { NetworkMode: "host", ReadonlyRootfs: true } });
    expect(JSON.stringify(spec)).not.toContain("172.18.0.1");
    expect((await state.ops.start(receipt)).state?.running).toBe(true);
  });
});

describe("installed sandbox images", () => {
  it("pins the daemon's native architecture and hashes the installed build context", async () => {
    const state = fakeEngine();
    expect(await sandboxNativePlatform(state.engine)).toBe("linux/arm64");
    const specs = await sandboxImageSpecs(state.engine, identity, release, true);
    expect(specs.map((spec) => spec.role)).toEqual(["worker-image", "broker-image", "proxy-image"]);
    for (const spec of specs) expect(spec).toMatchObject({ platform: "linux/arm64", nodePin: SANDBOX_NODE_PIN, sourceContextDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    state.engine.read = async () => '"s390x"';
    await expect(sandboxNativePlatform(state.engine)).rejects.toThrow();
  });

  it("builds a pinned tar context without ambient proxy values and retires only an unused exact image", async () => {
    const state = fakeEngine();
    const spec = (await sandboxImageSpecs(state.engine, identity, release, false)).find((spec) => spec.role === "broker-image")!;
    const dir = await mkdtemp(join(tmpdir(), "eden-sbx-EDEN-58-image-")); scratch.push(dir);
    const log = join(dir, "build.json");
    const docker = join(dir, "docker");
    const builtId = `sha256:${"0".repeat(64)}`;
    await writeFile(docker, `#!${process.execPath}\nconst {createHash}=require('node:crypto'); const {writeFileSync}=require('node:fs');let chunks=[];process.stdin.on('data',x=>chunks.push(x));process.stdin.on('end',()=>{const tar=Buffer.concat(chunks);writeFileSync(${JSON.stringify(log)},JSON.stringify({args:process.argv.slice(2),digest:createHash('sha256').update(tar).digest('hex'),proxy:process.env.HTTP_PROXY??null}));process.stdout.write(${JSON.stringify(`${builtId}\n`)});});\n`);
    await chmod(docker, 0o755);
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    vi.stubEnv("HTTP_PROXY", "synthetic-proxy-secret");
    state.onBuild(async () => {
      if (!await readFile(log).then(() => true, () => false)) return;
      state.objects.image.set(builtId, { ...state.objects.image.get(imageId), Id: builtId, tag: spec.name,
        RepoTags: [`${spec.name}:latest`], RepoDigests: [], Config: { ...state.objects.image.get(imageId).Config, Labels: spec.labels } });
      state.onBuild(async () => {});
    });
    const receipt = await buildSandboxImage(state.engine, spec);
    expect(validateSandboxImageReceipt(JSON.parse(JSON.stringify(receipt)))).toEqual(receipt);
    const proof = JSON.parse(await readFile(log, "utf8"));
    expect(proof.digest).toBe(spec.sourceContextDigest);
    expect(proof.proxy).toBeNull();
    expect(proof.args.slice(0, 2)).toEqual(["--host", state.engine.socket]);
    expect(proof.args).toContain("--build-arg");
    expect(await inspectSandboxImage(state.engine, receipt)).toBe(true);
    state.objects.image.get(builtId).RepoTags.push("foreign:latest");
    expect(await retireSandboxImage(state.engine, receipt)).toEqual({ id: builtId, reason: "shared" });
    state.objects.image.get(builtId).RepoTags = [`${spec.name}:latest`];
    state.objects.container.set(id(999), { Id: id(999), Image: builtId, State: { Running: false } });
    expect(await retireSandboxImage(state.engine, receipt)).toEqual({ id: builtId, reason: "in-use" });
    state.objects.container.delete(id(999));
    expect(await retireSandboxImage(state.engine, receipt)).toBeUndefined();
    expect(state.commands.at(-1)?.args).toEqual(["image", "rm", "--no-prune", `${spec.name}:latest`]);
    expect(() => validateSandboxImageReceipt({ ...receipt, spec: { ...spec, nodePin: "node:latest" } as SandboxImageSpec, specDigest: sandboxSpecDigest(spec) })).toThrow();
  });
});

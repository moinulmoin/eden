import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { DockerEngine } from "../src/eve-docker-engine.js";
import { inspectSandboxSession, removeSandboxWorker, removeSandboxWorkspace, stopSandboxWorker, type SandboxLedgerIdentity } from "../src/eve-docker-sandbox-resources.js";
import type { SandboxSessionRow } from "../src/eve-docker-sandbox-exec.js";

const identity: SandboxLedgerIdentity = { version: 1, engineId: "engine-eden-sbx-EDEN-58", projectId: "a".repeat(64),
  environment: "preview", name: "eden-sbx-eden-58-session", instance: "b".repeat(32), egress: "none" };
const hash = "c".repeat(64);
const key = createHash("sha256").update(`${identity.environment}\n${identity.name}`).digest("hex").slice(0, 24);
const name = (role: string, suffix = "") => `eden-docker-${role}-${key}-${identity.instance}${suffix}`;
const workerId = "d".repeat(64);
const imageId = `sha256:${"e".repeat(64)}`;
const row: SandboxSessionRow = { version: 1, hash, birth: "f".repeat(32), templateKey: "0".repeat(64), phase: "ready", volume: "created",
  worker: { stage: "created", birth: "1".repeat(32), imageId, proxyBirth: null, id: workerId } };
const labels = (role: string, birth: string, session?: string) => ({ "dev.eden.manager": "eden", "dev.eden.schema": "1", "dev.eden.provider": "docker",
  "dev.eden.project": identity.projectId, "dev.eden.environment": identity.environment, "dev.eden.name": identity.name,
  "dev.eden.instance": identity.instance, "dev.eden.role": role, "dev.eden.birth": birth, ...(session === undefined ? {} : { "dev.eden.session": session }) });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((close) => close())); });

async function daemon(egress: "none" | "registries" = "none") {
  const selected = { ...identity, egress };
  const receipt = egress === "none" ? structuredClone(row) : { ...structuredClone(row), worker: { ...row.worker!, proxyBirth: "2".repeat(32) } };
  const volumeName = name("workspace", `-${hash}`);
  const workerName = name("worker", `-${hash}`);
  const environment = ["PATH=/usr/local/bin", "NODE_VERSION=24.22.3", "YARN_VERSION=1.22.22", "HOME=/workspace/.home", "TMPDIR=/tmp", "LANG=C.UTF-8", "TERM=dumb"];
  const worker: any = {
    Id: workerId, Name: `/${workerName}`, Image: imageId, State: { Running: true, Paused: false, Restarting: false },
    Config: { Labels: labels("worker", receipt.worker!.birth, hash), User: "1000:1000", WorkingDir: "/workspace", OpenStdin: false, Tty: false, ExposedPorts: {},
      Entrypoint: ["/opt/eden-sandbox/worker-init"], Cmd: [egress], Env: [...environment, ...(egress === "none" ? [] : ["HTTPS_PROXY=http://127.0.0.1:17801", "https_proxy=http://127.0.0.1:17801"])] },
    HostConfig: {
      NetworkMode: "none", PublishAllPorts: false, PortBindings: {}, Privileged: false, AutoRemove: false, PidMode: "", UsernsMode: "", UTSMode: "",
      CapAdd: [], Binds: [], VolumesFrom: [], Devices: [], DeviceRequests: [], DeviceCgroupRules: [], GroupAdd: [], Sysctls: {}, Init: false,
      ReadonlyRootfs: true, CgroupnsMode: "private", IpcMode: "private", ShmSize: 64 * 1024 * 1024, NanoCpus: 1_000_000_000,
      Memory: 1024 * 1024 * 1024, MemorySwap: 1024 * 1024 * 1024, PidsLimit: 256, RestartPolicy: { Name: "no" }, LogConfig: { Type: "none" },
      CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], Tmpfs: { "/tmp": "rw,nosuid,nodev,mode=1777,size=128m" },
      Mounts: [{ Type: "volume", Source: volumeName, Target: "/workspace", ReadOnly: false }, ...(egress === "none" ? [] : [{ Type: "volume", Source: name("proxy-ipc"), Target: "/run/eden-proxy", ReadOnly: true, VolumeOptions: { NoCopy: true } }])] },
    NetworkSettings: { Networks: { none: {} }, Ports: {} },
    Mounts: [{ Type: "volume", Driver: "local", Name: volumeName, Destination: "/workspace", RW: true },
      ...(egress === "none" ? [] : [{ Type: "volume", Driver: "local", Name: name("proxy-ipc"), Destination: "/run/eden-proxy", RW: false }])],
  };
  const image = { Id: imageId, Os: "linux", Config: { Env: environment, Labels: {}, Volumes: {} } };
  const containers = new Map<string, any>([[workerId, worker]]);
  const volumes = new Map<string, any>([[volumeName, { Name: volumeName, Driver: "local", Scope: "local", Options: {}, Labels: labels("workspace", receipt.birth!, hash) }]]);
  if (egress !== "none") volumes.set(name("proxy-ipc"), { Name: name("proxy-ipc"), Driver: "local", Scope: "local", Options: {}, Labels: labels("proxy-ipc", receipt.worker!.proxyBirth!) });
  const root = await mkdtemp("/tmp/eden-sbx-EDEN-58-");
  const socket = join(root, "engine.sock");
  let pinnedId = identity.engineId;
  let lost = "";
  const commands: readonly string[][] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://local");
    const path = decodeURIComponent(url.pathname.replace(/^\/v1\.44/u, ""));
    let value: unknown;
    if (path === "/info") value = { ID: pinnedId, OSType: "linux" };
    else if (path.startsWith("/images/")) value = image;
    else if (path.startsWith("/volumes/")) value = volumes.get(path.slice("/volumes/".length));
    else if (path === "/containers/json") {
      const filter = JSON.parse(url.searchParams.get("filters") ?? "{}");
      value = [...containers.values()].filter((container) => filter.volume === undefined || container.Mounts.some((mount: any) => mount.Name === filter.volume[0]))
        .map((container) => ({ Id: container.Id, Names: [container.Name], Mounts: container.Mounts }));
    } else if (path.startsWith("/containers/")) {
      const reference = path.slice("/containers/".length, -"/json".length);
      value = [...containers.values()].find((container) => container.Id === reference || container.Name === `/${reference}`);
    }
    response.writeHead(value === undefined ? 404 : 200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(value ?? {}));
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  cleanups.push(async () => { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); await rm(root, { recursive: true, force: true }); });
  const engine: DockerEngine = { id: identity.engineId, socket: `unix://${socket}`, async assertPinned() {},
    async read() { throw new Error("unexpected read"); }, async inspect() { throw new Error("unexpected inspect"); },
    async mutate(args) {
      (commands as string[][]).push([...args]);
      if (args[0] === "stop") containers.get(args.at(-1)!)!.State.Running = false;
      else if (args[0] === "rm") containers.delete(args.at(-1)!);
      else if (args[0] === "volume" && args[1] === "rm") volumes.delete(args.at(-1)!);
      else throw new Error("unexpected mutation");
      if (lost === args[0]) throw new Error("synthetic-private-secret");
      return "";
    } };
  return { engine, identity: selected, row: receipt, worker, containers, volumes, commands, loseReply: (operation: string) => { lost = operation; }, changeEngine: () => { pinnedId = "foreign-engine"; } };
}

describe("independent exact session receipts", () => {
  it("proves worker configuration, stops/removes by full ID and removes only the now-unused workspace", async () => {
    const state = await daemon();
    const initial = await inspectSandboxSession(state.engine, state.identity, state.row);
    expect(initial).toMatchObject({ worker: { id: workerId, running: true, restart: "no" }, workspace: { birth: row.birth, driver: "local", scope: "local", consumers: [workerId] } });
    await expect(removeSandboxWorker(state.engine, state.identity, state.row)).rejects.toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN" });
    await expect(removeSandboxWorkspace(state.engine, state.identity, state.row)).rejects.toThrow();
    state.loseReply("stop");
    const stopped = await stopSandboxWorker(state.engine, state.identity, state.row);
    expect(stopped.worker?.running).toBe(false);
    expect(stopped.workspace?.consumers).toEqual([workerId]);
    state.loseReply("rm");
    expect((await removeSandboxWorker(state.engine, state.identity, state.row)).worker).toBeNull();
    expect((await removeSandboxWorkspace(state.engine, state.identity, state.row)).workspace).toBeNull();
    expect(state.commands.map((command) => command[0])).toEqual(["stop", "rm", "volume"]);
    expect(state.commands[1]).toEqual(["rm", workerId]);
  });

  it.each(["foreign-consumer", "wrong-id", "secret-env", "root-writable", "wrong-birth", "engine"])("refuses %s without deleting anything or exposing values", async (failure) => {
    const state = await daemon();
    if (failure === "foreign-consumer") state.containers.set("9".repeat(64), { Id: "9".repeat(64), Name: "/foreign", Mounts: state.worker.Mounts });
    if (failure === "wrong-id") { state.containers.delete(workerId); state.worker.Id = "9".repeat(64); state.containers.set(state.worker.Id, state.worker); }
    if (failure === "secret-env") state.worker.Config.Env.push("MODEL_KEY=synthetic-private-secret");
    if (failure === "root-writable") state.worker.HostConfig.ReadonlyRootfs = false;
    if (failure === "wrong-birth") state.volumes.values().next().value.Labels["dev.eden.birth"] = "9".repeat(32);
    if (failure === "engine") state.changeEngine();
    let error: any;
    try { await removeSandboxWorker(state.engine, state.identity, state.row); } catch (failure) { error = failure; }
    expect(error).toMatchObject({ code: "EVE_DOCKER_OWNERSHIP_UNPROVEN", remediation: expect.any(String) });
    expect(JSON.stringify(error)).not.toContain("synthetic-private-secret");
    expect(state.commands).toEqual([]);
  });

  it("checks the IPC birth and exact RO/NoCopy mount independently of the workspace", async () => {
    const state = await daemon("registries");
    expect((await inspectSandboxSession(state.engine, state.identity, state.row)).worker?.id).toBe(workerId);
    state.worker.HostConfig.Mounts[1].VolumeOptions.NoCopy = false;
    await expect(inspectSandboxSession(state.engine, state.identity, state.row)).rejects.toThrow();
    state.worker.HostConfig.Mounts[1].VolumeOptions.NoCopy = true;
    state.volumes.get(name("proxy-ipc")).Labels["dev.eden.birth"] = "9".repeat(32);
    await expect(inspectSandboxSession(state.engine, state.identity, state.row)).rejects.toThrow();
    expect(state.commands).toEqual([]);
  });

  it("treats tombstones and not-created stages as absence-only and never adopts an intent", async () => {
    const state = await daemon();
    state.containers.clear(); state.volumes.clear();
    const ended: SandboxSessionRow = { ...state.row, phase: "ended", volume: "removed", worker: { ...state.row.worker!, stage: "removed" } };
    expect(await inspectSandboxSession(state.engine, state.identity, ended)).toMatchObject({ worker: null, workspace: null });
    state.containers.set(workerId, state.worker);
    await expect(removeSandboxWorker(state.engine, state.identity, ended)).rejects.toThrow();
    state.containers.clear();
    const intent: SandboxSessionRow = { ...state.row, phase: "creating", volume: "intent", worker: null };
    await expect(inspectSandboxSession(state.engine, state.identity, intent)).rejects.toThrow();
    const notCreated: SandboxSessionRow = { ...intent, volume: "not-created" };
    expect(await inspectSandboxSession(state.engine, state.identity, notCreated)).toMatchObject({ worker: null, workspace: null });
    state.volumes.set(name("workspace", `-${hash}`), { Name: name("workspace", `-${hash}`), Driver: "local", Scope: "local", Options: {}, Labels: labels("workspace", row.birth!, hash) });
    await expect(removeSandboxWorkspace(state.engine, state.identity, notCreated)).rejects.toThrow();
    expect(state.commands).toEqual([]);
  });
});

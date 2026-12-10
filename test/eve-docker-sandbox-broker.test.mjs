import { spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, it, vi } from "vitest";

import { b64, collect, command, digest, events, eventually, rpcAt, template } from "../validation/sandbox-docker/client.mjs";
import { serve } from "../packages/cli/sandbox-docker/broker.mjs";
import { diskAvailable } from "../packages/cli/sandbox-docker/disk.mjs";
import { engineId, fakeEngine, workerImage } from "../packages/cli/test/eve-docker-sandbox-fake.mjs";

const auth = "a".repeat(64);
const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

async function fixture({ egress = "none", ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), "es59-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const socket = join(root, "eng.sock");
  const adminPath = join(root, "adm.sock");
  const ledgerPath = join(root, "ledger");
  await mkdir(ledgerPath);
  const engine = await fakeEngine(socket);
  cleanups.push(() => engine.close());
  const config = {
    version: 1, engineId, projectId: "b".repeat(64), environment: "preview", name: "unit",
    instance: "c".repeat(32), egress, workerImageId: workerImage, proxyIpc: egress === "none" ? null : { birth: "d".repeat(32) },
  };
  if (config.proxyIpc) {
    const key = digest(`${config.environment}\n${config.name}`).slice(0, 24);
    const Name = `eden-docker-proxy-ipc-${key}-${config.instance}`;
    engine.volumes.set(Name, {
      Name, Driver: "local", Scope: "local", Options: {},
      Labels: {
        "dev.eden.manager": "eden", "dev.eden.schema": "1", "dev.eden.provider": "docker",
        "dev.eden.project": config.projectId, "dev.eden.environment": config.environment, "dev.eden.name": config.name,
        "dev.eden.instance": config.instance, "dev.eden.role": "proxy-ipc", "dev.eden.birth": config.proxyIpc.birth,
      },
    });
  }
  const start = () => serve(config, auth, {
    ledgerPath, adminPath, socket, host: "127.0.0.1", port: 0, disk: async () => true, bootRetryMs: 10, ...options,
  });
  let broker = await start();
  cleanups.push(() => broker.close());
  const rpc = (op, data, signal) => rpcAt(`http://127.0.0.1:${broker.port}`, auth)(op, data, signal);
  const invoke = async (op, data) => {
    const response = await rpc(op, data);
    return { status: response.status, body: await response.json() };
  };
  const admin = (op, data) => new Promise((resolve, reject) => {
    const json = data === undefined ? undefined : JSON.stringify(data);
    const req = request({
      socketPath: adminPath, path: `/${op}`, method: "POST",
      headers: json ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(json) } : {},
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(json);
  });
  return {
    engine, rpc, invoke, admin, config, ledgerPath,
    offline: () => broker.close(),
    rawStart: async (body, token = auth) => {
      const res = await fetch(`http://127.0.0.1:${broker.port}/v1/start`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body,
      });
      return { status: res.status, body: await res.json() };
    },
    restart: async () => { await broker.close(); broker = await start(); await broker.booting; },
    open: async () => {
      expect((await admin("reconcile")).status).toBe(200);
      expect((await admin("admit")).body).toMatchObject({ admission: "open", reconciled: true });
    },
    first: async (session, value) => {
      const reply = await invoke("start", { session, template: template(value, config.egress) });
      expect(reply.status).toBe(200);
      return reply.body.state;
    },
    workspace: (session) => [...engine.volumes.values()].find((vol) =>
      vol.Labels["dev.eden.session"] === digest(JSON.stringify([config.instance, "eden-docker", session]))),
    worker: (session) => [...engine.containers.values()].find((container) =>
      container.Config.Labels["dev.eden.session"] === digest(JSON.stringify([config.instance, "eden-docker", session]))),
  };
}

const code = (kind) => `EVE_DOCKER_SANDBOX_${kind}`;
const hashFor = (f, session) => digest(JSON.stringify([f.config.instance, "eden-docker", session]));
const identityFor = ({ version, engineId, projectId, environment, name, instance, egress }) =>
  ({ version, engineId, projectId, environment, name, instance, egress });
const offlineScript = fileURLToPath(new URL("../packages/cli/sandbox-docker/offline.mjs", import.meta.url));

function readInventory(f, identity = identityFor(f.config), root = f.ledgerPath) {
  const subprocess = spawnSync(process.execPath, [offlineScript, "inventory", root], {
    input: JSON.stringify(identity), encoding: "utf8", timeout: 5000, maxBuffer: 512 * 1024,
  });
  if (subprocess.error) throw subprocess.error;
  expect(subprocess.stderr).toBe("");
  const lines = subprocess.stdout.trimEnd().split("\n");
  expect(lines.every((line) => Buffer.byteLength(line) <= 8192)).toBe(true);
  return { status: subprocess.status, records: lines.map((line) => JSON.parse(line)) };
}

function error(reply, status, kind) {
  expect(reply).toMatchObject({ status, body: { error: { code: code(kind), message: expect.any(String), remediation: expect.any(String) } } });
}

const started = async (f, req, signal) => {
  const response = await f.rpc("spawn", req, signal);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/x-ndjson");
  const stream = events(response);
  const first = (await stream.next()).value;
  expect(first).toMatchObject({ type: "started", process: expect.stringMatching(/^[a-f0-9]{32}$/u) });
  return { stream, process: first.process };
};

it("retries the no-argument C relay after a startup refusal", async () => {
  const root = await mkdtemp(join(tmpdir(), "es59-relay-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const name of ["worker.mjs", "protocol.mjs"]) {
    await copyFile(new URL(`../packages/cli/sandbox-docker/${name}`, import.meta.url), join(root, name));
  }
  await writeFile(join(root, "relay.mjs"), `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
if (process.argv.length !== 2) process.exit(2);
const attempt = join(import.meta.dirname, "attempt");
if (existsSync(attempt)) {
  process.stdout.write("ready\\n");
} else {
  writeFileSync(attempt, "");
  process.stderr.write(JSON.stringify({
    code: "EVE_DOCKER_SANDBOX_EGRESS_RELAY_START",
    remediation: "Verify the live proxy socket and free the worker's loopback relay port.",
  }) + "\\n");
  process.exitCode = 1;
}
`);
  const result = spawnSync(process.execPath, [join(root, "worker.mjs")], {
    env: { ...process.env, TMPDIR: root }, encoding: "utf8", timeout: 3000,
  });
  expect(result).toMatchObject({ status: 0, stdout: "ready\n", stderr: "" });
});

it("returns a retryable relay refusal without losing or reseeding the session", async () => {
  const f = await fixture({ egress: "registries" });
  await f.open();
  f.engine.faults.relayReady = false;
  error(await f.invoke("start", { session: "A", template: template("original", "registries") }), 409, "BUSY");
  expect(f.worker("A")).toBeUndefined();
  f.engine.faults.relayReady = true;
  const reply = await f.invoke("start", { session: "A", template: template("replacement", "registries") });
  expect(reply.status).toBe(200);
  const { state } = reply.body;
  expect((await f.invoke("readFile", { session: "A", state, path: "/workspace/born.txt" })).body).toEqual({ data: b64("original") });
  expect((await f.invoke("stop", { session: "A", state })).status).toBe(200);
  f.engine.faults.relayReady = false;
  error(await f.invoke("spawn", command("A", state, "never-sent")), 409, "BUSY");
  f.engine.faults.relayReady = true;
  expect(await f.invoke("resume", { session: "A", state })).toMatchObject({ status: 200, body: { state } });
});

it("keeps other sessions and admin disk responsive while a relay waits", async () => {
  const f = await fixture({ egress: "registries" });
  await f.open();
  const b = await f.first("B");
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  cleanups.push(() => release.resolve(false));
  f.engine.faults.relayReady = (worker) => {
    if (worker.Config.Labels["dev.eden.session"] !== hashFor(f, "A")) return true;
    entered.resolve();
    return release.promise;
  };
  const pending = f.invoke("start", { session: "A", template: template("original", "registries") });
  await entered.promise;
  const quick = async (run) => {
    const before = performance.now();
    const result = await run();
    expect(performance.now() - before).toBeLessThan(1000);
    return result;
  };
  expect(await quick(async () => collect(events(await f.rpc("spawn", command("B", b, "done"))))))
    .toMatchObject([{ type: "started" }, { type: "stdout" }, { type: "exit", exitCode: 0 }]);
  expect((await quick(() => f.admin("disk"))).status).toBe(200);
  const running = await quick(() => started(f, command("B", b, "hold")));
  expect((await quick(() => f.invoke("kill", { session: "B", state: b, process: running.process }))).status).toBe(200);
  expect(await collect(running.stream)).toEqual([{ type: "exit", exitCode: 137 }]);
  expect((await quick(() => f.invoke("resume", { session: "B", state: b }))).status).toBe(200);
  expect((await quick(() => f.invoke("end", { session: "B", state: b }))).status).toBe(200);
  expect(f.worker("A").State.Running).toBe(true);
  release.resolve(false);
  error(await pending, 409, "BUSY");
  expect(f.worker("A")).toBeUndefined();
  f.engine.faults.relayReady = true;
  const a = await f.first("A", "replacement");
  expect((await f.invoke("readFile", { session: "A", state: a, path: "/workspace/born.txt" })).body).toEqual({ data: b64("original") });
});

for (const op of ["start", "resume", "spawn"]) {
  for (const action of ["drain", "reconcile", "fence"]) {
    it(`lets ${action} defeat a waiting ${op} without starting another worker`, async () => {
      const f = await fixture({ egress: "registries" });
      await f.open();
      const state = await f.first("A");
      expect((await f.invoke("stop", { session: "A", state })).status).toBe(200);
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      cleanups.push(() => release.resolve(true));
      f.engine.faults.relayReady = () => { entered.resolve(); return release.promise; };
      const body = op === "start" ? { session: "A", template: template("replacement", "registries") } :
        op === "spawn" ? command("A", state, "never-sent") : { session: "A", state };
      const pending = f.invoke(op, body);
      await entered.promise;
      const before = performance.now();
      expect((await f.admin(action)).status).toBe(200);
      expect(performance.now() - before).toBeLessThan(1000);
      error(await pending, 503, "FENCED");
      release.resolve(true);
      expect(f.worker("A")).toBeUndefined();
      expect((await f.admin("status")).body).toMatchObject({ admission: "fenced", active: 0 });
      await f.offline();
      expect(readInventory(f).records).toMatchObject([
        { type: "ledger" }, { type: "session", row: { phase: "ready", worker: { stage: "removed" } } },
        { type: "complete", records: 1 },
      ]);
    });
  }
  it(`lets end remove the same session during a waiting ${op}`, async () => {
    const f = await fixture({ egress: "registries" });
    await f.open();
    const state = await f.first("A");
    expect((await f.invoke("stop", { session: "A", state })).status).toBe(200);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    cleanups.push(() => release.resolve(true));
    f.engine.faults.relayReady = () => { entered.resolve(); return release.promise; };
    const body = op === "start" ? { session: "A", template: template("replacement", "registries") } :
      op === "spawn" ? command("A", state, "never-sent") : { session: "A", state };
    const pending = f.invoke(op, body);
    await entered.promise;
    expect((await f.invoke("end", { session: "A", state })).status).toBe(200);
    error(await pending, 404, "GONE");
    expect(f.worker("A")).toBeUndefined();
    expect(f.workspace("A")).toBeUndefined();
    await f.offline();
    expect(readInventory(f).records).toMatchObject([
      { type: "ledger" }, { type: "session", row: { phase: "ended", volume: "removed", worker: { stage: "removed" } } },
      { type: "complete", records: 1 },
    ]);
  });
}

it("does not let a stale RPC process token kill a waiting worker", async () => {
  const f = await fixture({ egress: "registries" });
  await f.open();
  const state = await f.first("A");
  const old = await started(f, command("A", state, "hold"));
  expect((await f.invoke("kill", { session: "A", state, process: old.process })).status).toBe(200);
  expect(await collect(old.stream)).toEqual([{ type: "exit", exitCode: 137 }]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  cleanups.push(() => release.resolve(true));
  f.engine.faults.relayReady = () => { entered.resolve(); return release.promise; };
  const pending = f.invoke("spawn", command("A", state, "never-sent"));
  await entered.promise;
  const worker = f.worker("A");
  error(await f.invoke("kill", { session: "A", state, process: old.process }), 404, "GONE");
  expect(f.worker("A")).toBe(worker);
  expect(worker.State.Running).toBe(true);
  expect((await f.invoke("end", { session: "A", state })).status).toBe(200);
  error(await pending, 404, "GONE");
});

it("removes the exact waiting worker when its HTTP caller disconnects", async () => {
  const f = await fixture({ egress: "registries" });
  await f.open();
  const state = await f.first("A");
  expect((await f.invoke("stop", { session: "A", state })).status).toBe(200);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  cleanups.push(() => release.resolve(true));
  f.engine.faults.relayReady = () => { entered.resolve(); return release.promise; };
  const abort = new AbortController();
  const pending = f.rpc("spawn", command("A", state, "never-sent"), abort.signal);
  await entered.promise;
  abort.abort();
  await expect(pending).rejects.toThrow();
  await eventually(() => !f.worker("A"));
  expect(f.workspace("A")).toBeDefined();
  f.engine.faults.relayReady = true;
  expect(await f.invoke("resume", { session: "A", state })).toMatchObject({ status: 200, body: { state } });
});

it("removes a killed waiting worker without leaving an ambiguous receipt", async () => {
  const f = await fixture({ egress: "registries" });
  await f.open();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  cleanups.push(() => release.resolve(true));
  f.engine.faults.relayReady = () => { entered.resolve(); return release.promise; };
  const pending = f.invoke("start", { session: "A", template: template("original", "registries") });
  await entered.promise;
  f.engine.stop(f.worker("A"));
  error(await pending, 503, "INDETERMINATE");
  expect(f.worker("A")).toBeUndefined();
  await f.offline();
  expect(readInventory(f).records).toMatchObject([
    { type: "ledger" }, { type: "session", row: { phase: "ready", worker: { stage: "removed" } } },
    { type: "complete", records: 1 },
  ]);
});

it("counts waiting workers against all four production slots and both canary slots", async () => {
  const f = await fixture({ egress: "registries" });
  await f.open();
  const b = await f.first("B");
  for (const session of ["C", "D"]) await f.first(session);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  cleanups.push(() => release.resolve(false));
  f.engine.faults.relayReady = () => { entered.resolve(); return release.promise; };
  const a = f.invoke("start", { session: "A", template: template("A", "registries") });
  await entered.promise;
  error(await f.invoke("start", { session: "E", template: template("E", "registries") }), 413, "LIMIT");
  expect(f.workspace("E")).toBeUndefined();
  expect(f.engine.containers.size).toBe(4);
  release.resolve(true);
  expect((await a).status).toBe(200);
  expect((await f.admin("canaries", { sessions: ["canary-a", "canary-b"] })).status).toBe(200);
  const canaries = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  let count = 0;
  cleanups.push(() => canaries.resolve(true));
  f.engine.faults.relayReady = () => {
    if (++count === 2) waiting.resolve();
    return canaries.promise;
  };
  const pending = ["canary-a", "canary-b"].map((session) => f.invoke("start", { session, template: template(session, "registries") }));
  await waiting.promise;
  expect(f.engine.containers.size).toBe(6);
  error(await f.invoke("start", { session: "canary-a", template: template("canary-a", "registries") }), 409, "BUSY");
  error(await f.invoke("resume", { session: "E", state: b }), 503, "FENCED");
  expect((await f.admin("drain")).status).toBe(200);
  for (const reply of await Promise.all(pending)) error(reply, 503, "FENCED");
  expect(f.engine.containers.size).toBe(0);
});

it("authenticates before parsing and accepts only the local admission actions", async () => {
  const f = await fixture();
  error(await f.rawStart("{", "wrong"), 401, "UNAUTHORIZED");
  error(await f.rawStart("{"), 400, "POLICY");
  error(await f.invoke("start", { session: "A", template: template() }), 503, "FENCED");
  error(await f.invoke("admit", {}), 400, "POLICY");
  error(await f.admin("admit"), 503, "FENCED");
  const boot = await f.admin("status");
  expect((await f.admin("reconcile")).body).toMatchObject({ admission: "fenced", reconciled: true });
  expect((await f.admin("canaries", { sessions: ["canary"] })).body.admission).toBe("canaries");
  error(await f.invoke("start", { session: "A", template: template() }), 503, "FENCED");
  const state = await f.first("canary");
  error(await f.admin("admit"), 503, "FENCED");
  expect((await f.admin("fence")).body.admission).toBe("fenced");
  await f.restart();
  expect((await f.admin("reconcile")).body).toMatchObject({ admission: "fenced", reconciled: true });
  error(await f.admin("admit"), 503, "FENCED");
  error(await f.admin("canaries", { sessions: ["replacement"] }), 503, "FENCED");
  expect((await f.admin("canaries", { sessions: ["canary"] })).body.admission).toBe("canaries");
  expect((await f.invoke("end", { session: "canary", state })).status).toBe(200);
  const admitted = await f.admin("admit");
  expect(admitted.body.epoch).toBeGreaterThan(boot.body.epoch);
  expect(admitted.body.admission).toBe("open");
  error(await f.invoke("spawn", { ...command("canary", state, "touch"), mounts: [] }), 400, "POLICY");
  const forged = template();
  forged.seeds[0].sha256 = digest("not the seed");
  error(await f.invoke("start", { session: "bad-seed", template: forged }), 400, "POLICY");
  expect(f.workspace("bad-seed")).toBeUndefined();
  const oversized = template();
  oversized.seeds[0].path = "é".repeat(128);
  error(await f.invoke("start", { session: "oversized-seed", template: oversized }), 400, "POLICY");
  expect(f.workspace("oversized-seed")).toBeUndefined();
  expect(f.worker("oversized-seed")).toBeUndefined();
});

it("serializes duplicate starts, seeds skills once and isolates handles and binary files", async () => {
  const f = await fixture();
  await f.open();
  const [a, duplicate] = await Promise.all([f.first("A", "first"), f.first("A", "second")]);
  expect(duplicate).toEqual(a);
  const b = await f.first("B");
  expect(b).not.toEqual(a);
  const path = "/workspace/data.bin";
  const data = b64([0, 255, 0, 42]);
  expect((await f.invoke("writeFiles", { session: "A", state: a, files: [{ path, data }] })).status).toBe(200);
  expect((await f.invoke("readFile", { session: "B", state: b, path })).body).toEqual({ data: null });
  error(await f.invoke("readFile", { session: "B", state: a, path }), 409, "OWNERSHIP");
  error(await f.invoke("resume", { session: "B", state: a }), 409, "OWNERSHIP");
  error(await f.invoke("removePath", { session: "A", state: a, path: "/workspace/../escaped", force: true, recursive: true }), 400, "POLICY");
  const skill = "/workspace/.home/.agents/skills/demo/SKILL.md";
  expect((await f.invoke("readFile", { session: "A", state: a, path: skill })).body).toEqual({ data: b64("demo") });
  const original = f.worker("A").Id;
  expect((await f.invoke("stop", { session: "A", state: a })).status).toBe(200);
  expect(f.worker("A")).toBeUndefined();
  const resumed = await f.invoke("resume", { session: "A", state: a });
  expect(resumed.body).toEqual({ state: a });
  expect(f.worker("A").Id).not.toBe(original);
  expect(await f.first("A", "replacement")).toEqual(a);
  expect((await f.invoke("readFile", { session: "A", state: a, path })).body).toEqual({ data });
  expect([b64("first"), b64("second")]).toContain((await f.invoke("readFile", {
    session: "A", state: a, path: "/workspace/born.txt",
  })).body.data);
});

it("linearizes null end with an in-flight birth and rejects delayed work", async () => {
  const f = await fixture();
  await f.open();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.engine.faults.pauseVolume = () => { entered.resolve(); return release.promise; };
  const birth = f.first("A");
  await entered.promise;
  const remove = f.invoke("end", { session: "A", state: null });
  release.resolve();
  const [state, ended] = await Promise.all([birth, remove]);
  expect(ended.status).toBe(200);
  expect(f.worker("A")).toBeUndefined();
  expect(f.workspace("A")).toBeUndefined();
  expect((await f.invoke("end", { session: "A", state })).status).toBe(200);
  expect((await f.invoke("idle", { session: "never", state: null })).status).toBe(200);
  expect(f.workspace("never")).toBeUndefined();
  expect((await f.invoke("end", { session: "never", state: null })).status).toBe(200);
  error(await f.invoke("start", { session: "never", template: template() }), 404, "GONE");
  error(await f.invoke("start", { session: "A", template: template() }), 404, "GONE");
  error(await f.invoke("resume", { session: "A", state }), 404, "GONE");
});

it("never recreates a proved missing workspace and never consumes a foreign replacement", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  await f.invoke("stop", { session: "A", state });
  const workspace = f.workspace("A");
  f.engine.volumes.delete(workspace.Name);
  error(await f.invoke("resume", { session: "A", state }), 404, "GONE");
  error(await f.invoke("start", { session: "A", template: template() }), 404, "GONE");
  const replacement = { ...workspace, Labels: { ...workspace.Labels, "dev.eden.birth": "e".repeat(32) } };
  f.engine.volumes.set(replacement.Name, replacement);
  error(await f.invoke("resume", { session: "A", state }), 409, "OWNERSHIP");
  error(await f.invoke("end", { session: "A", state: null }), 409, "OWNERSHIP");
  expect(f.engine.volumes.get(replacement.Name)).toBe(replacement);
});

it.each(["createVolume", "createWorker"])("recovers the exact receipt after a lost %s reply without finishing the birth", async (fault) => {
  const f = await fixture();
  await f.open();
  f.engine.faults[fault] = true;
  error(await f.invoke("start", { session: "A", template: template() }), 503, "INDETERMINATE");
  const volume = f.workspace("A");
  const worker = f.worker("A");
  expect(volume).toBeDefined();
  if (fault === "createWorker") expect(worker).toBeDefined();
  await f.restart();
  await f.open();
  expect(f.workspace("A")).toBe(volume);
  expect(f.worker("A")).toBeUndefined();
  error(await f.invoke("start", { session: "A", template: template() }), 503, "INDETERMINATE");
  await f.offline();
  const { status, records } = readInventory(f);
  expect(status).toBe(0);
  expect(records[1]).toMatchObject({ type: "session", row: {
    hash: hashFor(f, "A"), phase: "creating", volume: "created", birth: volume.Labels["dev.eden.birth"],
    worker: worker ? { id: worker.Id, stage: "removed" } : null,
  } });
  expect(records[2]).toEqual({ type: "complete", records: 1 });
  await f.restart();
  await f.open();
  expect((await f.invoke("end", { session: "A", state: null })).status).toBe(200);
  expect(f.workspace("A")).toBeUndefined();
});

it.each(["createVolume", "createWorker"])("isolates a disputed %s without blocking other sessions", async (fault) => {
  const f = await fixture();
  await f.open();
  f.engine.faults[fault] = true;
  error(await f.invoke("start", { session: "A", template: template() }), 503, "INDETERMINATE");
  const volume = f.workspace("A");
  const worker = f.worker("A");
  if (worker) worker.HostConfig.NetworkMode = "bridge";
  else volume.Options = { device: "/foreign" };
  await f.restart();
  expect((await f.admin("status")).body).toMatchObject({ admission: "fenced" });
  await expect(readFile(join(f.ledgerPath, "boot.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await f.open();
  error(await f.invoke("start", { session: "A", template: template() }), 503, "INDETERMINATE");
  error(await f.invoke("end", { session: "A", state: null }), 503, "INDETERMINATE");
  f.engine.faults[fault] = false;
  await f.first("B");
  expect(f.worker("B").State.Running).toBe(true);
  error(await f.admin("drain"), 503, "INDETERMINATE");
  expect(f.workspace("A")).toBe(volume);
  expect(f.worker("A")).toBe(worker);
  expect(f.worker("B").State.Running).toBe(true);
  await f.offline();
  const { status, records } = readInventory(f);
  expect(status).toBe(0);
  expect(records.find(({ row }) => row?.hash === hashFor(f, "A"))).toMatchObject({
    type: "session", row: worker ? { volume: "created", worker: { stage: "intent", id: null } } :
      { volume: "intent", worker: null },
  });
  expect(records.at(-1)).toEqual({ type: "complete", records: 2 });
});

it("does not receipt a matching workspace with a foreign consumer", async () => {
  const f = await fixture();
  await f.open();
  f.engine.faults.createVolume = true;
  error(await f.invoke("start", { session: "A", template: template() }), 503, "INDETERMINATE");
  const volume = f.workspace("A");
  const foreign = f.engine.foreign("unrelated", volume.Name);
  await f.restart();
  await f.open();
  error(await f.invoke("end", { session: "A", state: null }), 503, "INDETERMINATE");
  expect(f.workspace("A")).toBe(volume);
  expect(f.engine.containers.get(foreign.Id)).toBe(foreign);
  await f.offline();
  expect(readInventory(f).records[1]).toMatchObject({ row: { hash: hashFor(f, "A"), volume: "intent" } });
});

it.each(["createVolume", "createWorker"])("records an absent %s before retrying with a fresh intent", async (fault) => {
  const f = await fixture();
  await f.open();
  const state = fault === "createWorker" ? await f.first("A") : undefined;
  if (state) expect((await f.invoke("stop", { session: "A", state })).status).toBe(200);
  f.engine.faults[fault] = "absent";
  const req = state ? ["resume", { session: "A", state }] : ["start", { session: "A", template: template() }];
  error(await f.invoke(...req), 503, "INDETERMINATE");
  expect(f.worker("A")).toBeUndefined();
  await f.restart();
  await f.open();
  await f.offline();
  const inventory = readInventory(f);
  expect(inventory.status).toBe(0);
  const { row } = inventory.records[1];
  expect(row).toMatchObject(state ? {
    phase: "ready", volume: "created", worker: { stage: "not-created", id: null },
  } : { phase: "creating", volume: "not-created", worker: null });
  await f.restart();
  await f.open();
  f.engine.faults[fault] = false;
  const reply = await f.invoke(...req);
  expect(reply.status).toBe(200);
  if (state) {
    expect(reply.body.state).toEqual(state);
    expect(f.worker("A").Config.Labels["dev.eden.birth"]).not.toBe(row.worker.birth);
    expect((await f.invoke("readFile", { session: "A", state, path: "/workspace/born.txt" })).body).toEqual({ data: b64("first") });
  } else {
    expect(reply.body.state.handle).not.toBe(row.birth);
  }
});

it("keeps a ready workspace usable after recovering a lost worker create reply", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A", "original");
  await f.invoke("stop", { session: "A", state });
  f.engine.faults.createWorker = true;
  error(await f.invoke("resume", { session: "A", state }), 503, "INDETERMINATE");
  const worker = f.worker("A");
  expect(worker.State.Running).toBe(false);
  f.engine.faults.createWorker = false;
  await f.restart();
  await f.open();
  expect(f.engine.containers.has(worker.Id)).toBe(false);
  expect((await f.invoke("resume", { session: "A", state })).body).toEqual({ state });
  expect((await f.invoke("readFile", { session: "A", state, path: "/workspace/born.txt" })).body).toEqual({ data: b64("original") });
});

it("recovers lost removal replies but keeps an unproved delete fenced from new work", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  f.engine.faults.blockedDelete = true;
  error(await f.invoke("end", { session: "A", state }), 503, "INDETERMINATE");
  expect(f.worker("A")).toBeUndefined();
  expect(f.workspace("A")).toBeDefined();
  error(await f.invoke("resume", { session: "A", state }), 404, "GONE");
  f.engine.faults.blockedDelete = false;
  f.engine.faults.deleteVolume = true;
  expect((await f.invoke("end", { session: "A", state: null })).status).toBe(200);
  expect((await f.invoke("end", { session: "A", state })).status).toBe(200);
  expect(f.workspace("A")).toBeUndefined();
});

it("does not stop an exact-name copy or delete a volume with an unrecorded consumer", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const owned = f.worker("A");
  const foreign = f.engine.foreign("foreign-consumer", f.workspace("A").Name);
  error(await f.invoke("end", { session: "A", state }), 409, "OWNERSHIP");
  expect(owned.State.Running).toBe(true);
  expect(foreign.State.Running).toBe(true);
  f.engine.containers.delete(foreign.Id);
  f.engine.containers.delete(owned.Id);
  const copy = f.engine.foreign(owned.Name.slice(1));
  copy.Config.Labels = owned.Config.Labels;
  error(await f.invoke("end", { session: "A", state: null }), 409, "OWNERSHIP");
  expect(f.engine.containers.get(copy.Id)).toBe(copy);
  expect(f.workspace("A")).toBeDefined();
});

it("streams binary stdout and stderr, ordered stdin, and an observed nonzero exit", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const opened = await started(f, command("A", state, "raw", { stdin: true }));
  expect((await opened.stream.next()).value).toEqual({ type: "stdout", data: b64([0, 255]) });
  expect((await opened.stream.next()).value).toEqual({ type: "stderr", data: b64("err") });
  const process = opened.process;
  expect((await f.invoke("input", { session: "A", state, process, data: b64("f"), eof: false })).status).toBe(200);
  expect((await f.invoke("input", { session: "A", state, process, data: b64("oo"), eof: false })).status).toBe(200);
  expect((await f.invoke("input", { session: "A", state, process, data: "", eof: true })).status).toBe(200);
  expect(await collect(opened.stream)).toEqual([{ type: "stdout", data: b64("foo") }, { type: "exit", exitCode: 7 }]);
});

it("keeps a pending stdin write busy after its HTTP client disconnects", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const opened = await started(f, command("A", state, "raw", { stdin: true }));
  await opened.stream.next();
  await opened.stream.next();
  const first = Buffer.from("first chunk still flushing");
  const body = { session: "A", state, process: opened.process, data: b64(first), eof: false };
  const held = Promise.withResolvers();
  const flushed = Promise.withResolvers();
  let release;
  const send = Socket.prototype.write;
  const write = vi.spyOn(Socket.prototype, "write").mockImplementation(function (data, ...args) {
    if (!Buffer.isBuffer(data) || !data.equals(first)) return send.call(this, data, ...args);
    const done = args.pop();
    release = () => {
      release = undefined;
      send.call(this, data, ...args, (error) => { done(error); flushed.resolve(); });
    };
    held.resolve();
    return false;
  });
  const closed = Promise.withResolvers();
  const requests = channel("http.server.request.start");
  const observe = ({ request, response }) => {
    if (request.url === "/v1/input") response.once("close", closed.resolve);
  };
  requests.subscribe(observe);
  try {
    const controller = new AbortController();
    const input = f.rpc("input", body, controller.signal).catch((error) => error);
    await held.promise;
    controller.abort();
    expect(await input).toMatchObject({ name: "AbortError" });
    await closed.promise;
    error(await f.invoke("input", { ...body, data: b64("second") }), 409, "BUSY");
    release();
    await flushed.promise;
    expect((await f.invoke("input", { ...body, data: b64("second") })).status).toBe(200);
    expect((await f.invoke("input", { ...body, data: "", eof: true })).status).toBe(200);
    expect(await collect(opened.stream)).toEqual([
      { type: "stdout", data: b64(first.toString() + "second") }, { type: "exit", exitCode: 7 },
    ]);
  } finally {
    release?.();
    requests.unsubscribe(observe);
    write.mockRestore();
  }
});

it("counts decoded environment bytes rather than JSON escapes", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const value = "\\".repeat(32 * 1024 - 1);
  const opened = await started(f, command("A", state, "done", { env: { X: value } }));
  expect((await collect(opened.stream)).at(-1)).toEqual({ type: "exit", exitCode: 0 });
  error(await f.invoke("spawn", command("A", state, "done", { env: { X: value + "a" } })), 413, "LIMIT");
});

it("binds commands to the matching birth and refuses a second command until kill is proved", async () => {
  const f = await fixture();
  await f.open();
  const a = await f.first("A");
  const b = await f.first("B");
  const opened = await started(f, command("A", a, "hold"));
  const process = opened.process;
  error(await f.invoke("spawn", command("A", a, "hold")), 409, "BUSY");
  error(await f.invoke("kill", { session: "B", state: b, process }), 404, "GONE");
  expect((await f.invoke("idle", { session: "A", state: null })).status).toBe(200);
  expect(f.worker("A").State.Running).toBe(true);
  expect((await f.admin("fence")).body.admission).toBe("fenced");
  expect((await f.invoke("kill", { session: "A", state: a, process })).status).toBe(200);
  expect(await collect(opened.stream)).toEqual([{ type: "exit", exitCode: 137 }]);
  expect(f.worker("A")).toBeUndefined();
  expect(f.worker("B").State.Running).toBe(true);
});

it("fences an unproved kill and does not launch new compute until it reconciles", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const original = f.worker("A");
  const held = await started(f, command("A", state, "hold"));
  f.engine.faults.blockedKill = true;
  error(await f.invoke("kill", { session: "A", state, process: held.process }), 503, "INDETERMINATE");
  expect((await collect(held.stream)).at(-1)).toMatchObject({ type: "error", error: { code: code("INDETERMINATE") } });
  expect(f.worker("A")).toBe(original);
  expect(original.State.Running).toBe(true);
  error(await f.invoke("spawn", command("A", state, "hold")), 503, "FENCED");
  error(await f.admin("reconcile"), 503, "INDETERMINATE");
  error(await f.admin("admit"), 503, "FENCED");
  f.engine.faults.blockedKill = false;
  await f.open();
  expect(f.worker("A")).toBeUndefined();
  expect((await f.invoke("resume", { session: "A", state })).body).toEqual({ state });
  expect(f.worker("A").Id).not.toBe(original.Id);
});

it.each([["overflow", "LIMIT"], ["unobserved", "INDETERMINATE"], ["hold", "TIMEOUT"]])(
  "stops the worker without replay after %s",
  async (script, kind) => {
    const f = await fixture({ commandMs: script === "hold" ? 250 : 15_000 });
    await f.open();
    const state = await f.first("A");
    const opened = await started(f, command("A", state, script));
    const remainder = await collect(opened.stream);
    expect(remainder.at(-1)).toMatchObject({ type: "error", error: { code: code(kind) } });
    expect(remainder.filter((event) => event.type === "stdout")
      .reduce((n, event) => n + Buffer.from(event.data, "base64").length, 0)).toBeLessThanOrEqual(1024 * 1024);
    expect(f.worker("A")).toBeUndefined();
    expect((await f.invoke("resume", { session: "A", state })).body).toEqual({ state });
  },
);

it("stops a disconnected or externally killed command without losing the workspace", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const abort = new AbortController();
  await started(f, command("A", state, "hold"), abort.signal);
  abort.abort();
  await eventually(() => f.worker("A") === undefined);
  await eventually(async () => (await f.invoke("resume", { session: "A", state })).status === 200);
  const opened = await started(f, command("A", state, "hold"));
  f.engine.stop(f.worker("A"));
  expect((await collect(opened.stream)).at(-1)).toMatchObject({ type: "error", error: { code: code("INDETERMINATE") } });
  expect((await f.invoke("readFile", { session: "A", state, path: "/workspace/born.txt" })).body).toEqual({ data: b64("first") });
});

it("restarts, verifies the engine, and admits by itself with a boot receipt without reseeding", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const id = f.worker("A").Id;
  const before = (await f.admin("status")).body;
  await f.restart();
  const after = (await f.admin("status")).body;
  expect(after).toMatchObject({ admission: "open", reconciled: true, active: 0 });
  expect(after.epoch).toBeGreaterThan(before.epoch);
  expect(JSON.parse(await readFile(join(f.ledgerPath, "boot.json"), "utf8")))
    .toEqual({ version: 1, epoch: after.epoch, admission: "open", sessions: 1 });
  expect(f.worker("A")).toBeUndefined();
  expect((await f.invoke("resume", { session: "A", state })).body).toEqual({ state });
  expect(f.worker("A").Id).not.toBe(id);
  expect((await f.invoke("readFile", { session: "A", state, path: "/workspace/born.txt" })).body).toEqual({ data: b64("first") });
});

it("stays fenced after a restart on another engine until the operator reconciles", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const id = f.worker("A").Id;
  f.engine.changeId("different-fake-engine");
  await f.restart();
  expect((await f.admin("status")).body).toMatchObject({ admission: "fenced", reconciled: false });
  error(await f.invoke("resume", { session: "A", state }), 503, "FENCED");
  await expect(readFile(join(f.ledgerPath, "boot.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(f.worker("A").Id).toBe(id);
  f.engine.changeId(engineId);
  await f.open();
  expect((await f.invoke("resume", { session: "A", state })).body).toEqual({ state });
});

it("stays fenced and unreconciled after a restart that follows an operator fence", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  expect((await f.admin("fence")).body.admission).toBe("fenced");
  await f.restart();
  expect((await f.admin("status")).body).toMatchObject({ admission: "fenced", reconciled: false });
  const refused = await f.rpc("resume", { session: "A", state });
  expect(refused.headers.get("retry-after")).toBeNull();
  error({ status: refused.status, body: await refused.json() }, 503, "FENCED");
  await expect(readFile(join(f.ledgerPath, "boot.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("bounds concurrent compute and stops on idle or disk pressure without deleting data", async () => {
  let clock = 100;
  let available = true;
  const f = await fixture({ now: () => clock, disk: async () => available, idleMs: 50, sweepMs: 20 });
  await f.open();
  const a = await f.first("A");
  await Promise.all(["B", "C"].map((session) => f.first(session)));
  await f.first("D");
  error(await f.invoke("start", { session: "E", template: template() }), 413, "LIMIT");
  expect(f.workspace("E")).toBeUndefined();
  clock += 51;
  await eventually(() => f.engine.containers.size === 0);
  expect(f.engine.volumes.size).toBe(4);
  expect((await f.invoke("resume", { session: "A", state: a })).status).toBe(200);
  available = false;
  await eventually(() => f.worker("A") === undefined);
  error(await f.invoke("resume", { session: "A", state: a }), 507, "DISK");
  expect(f.workspace("A")).toBeDefined();
  expect((await f.invoke("end", { session: "A", state: a })).status).toBe(200);
});

it("stops other proved workers under pressure and fences without touching a disputed worker", async () => {
  let available = true;
  const f = await fixture({ disk: async () => available, sweepMs: 60_000 });
  await f.open();
  await f.first("A");
  const b = await f.first("B");
  const disputed = f.worker("A");
  disputed.HostConfig.ReadonlyRootfs = false;
  available = false;
  error(await f.invoke("resume", { session: "B", state: b }), 409, "OWNERSHIP");
  expect(f.worker("A")).toBe(disputed);
  expect(disputed.State.Running).toBe(true);
  expect(f.worker("B")).toBeUndefined();
  expect(f.engine.volumes.size).toBe(2);
  expect((await f.admin("status")).body).toMatchObject({ admission: "fenced", reconciled: false });
});

it("drains live work, verifies the fenced epoch, and retains the exact workspaces", async () => {
  const f = await fixture();
  await f.open();
  const a = await f.first("A");
  await f.first("B");
  const held = await started(f, command("A", a, "hold", { stdin: true }));
  const before = (await f.admin("status")).body;
  expect(before.active).toBe(1);
  const foreign = f.engine.foreign("unrelated");
  const drained = await f.admin("drain");
  expect(drained).toMatchObject({ status: 200, body: { admission: "fenced", active: 0, reconciled: true } });
  expect(drained.body.epoch).toBeGreaterThan(before.epoch);
  expect((await f.admin("status")).body).toEqual(drained.body);
  expect((await collect(held.stream)).at(-1)).toMatchObject({ type: "error", error: { code: code("IO") } });
  expect([...f.engine.containers.values()]).toEqual([foreign]);
  expect(f.engine.volumes.size).toBe(2);
  error(await f.invoke("resume", { session: "A", state: a }), 503, "FENCED");
  expect((await f.admin("admit")).status).toBe(200);
  expect((await f.invoke("readFile", { session: "A", state: a, path: "/workspace/born.txt" })).body).toEqual({ data: b64("first") });
});

it("does not use a volume listing with warnings as drain proof", async () => {
  const f = await fixture();
  await f.open();
  await f.first("A");
  const worker = f.worker("A");
  f.engine.faults.volumeWarnings = ["Local volumes could not be fully listed"];
  error(await f.admin("drain"), 503, "INDETERMINATE");
  expect((await f.admin("status")).body).toMatchObject({ admission: "fenced", reconciled: false });
  expect(f.worker("A")).toBe(worker);
  expect(worker.State.Running).toBe(true);
  f.engine.faults.volumeWarnings = [];
  await f.open();
  expect(f.worker("A")).toBeUndefined();
  expect(f.workspace("A")).toBeDefined();
});

it("reserves two canary workers beyond all four production slots and retains both reservations on restart", async () => {
  const f = await fixture();
  await f.open();
  const production = ["P1", "P2", "P3", "P4"];
  for (const session of production) await f.first(session);
  const workers = production.map((session) => f.worker(session));
  error(await f.invoke("start", { session: "P5", template: template() }), 413, "LIMIT");
  error(await f.admin("canaries", { sessions: ["A", "B", "C"] }), 400, "POLICY");
  expect((await f.admin("canaries", { sessions: ["A", "B"] })).body.admission).toBe("canaries");
  const a = await f.first("A");
  const b = await f.first("B");
  expect(f.worker("A").State.Running).toBe(true);
  expect(f.worker("B").State.Running).toBe(true);
  expect(f.engine.containers.size).toBe(6);
  expect(production.map((session) => f.worker(session))).toEqual(workers);
  expect(workers.every((worker) => worker.State.Running)).toBe(true);
  error(await f.invoke("start", { session: "C", template: template() }), 503, "FENCED");
  error(await f.admin("admit"), 503, "FENCED");
  await f.restart();
  expect((await f.admin("status")).body).toMatchObject({ admission: "fenced", reconciled: false });
  expect(f.engine.containers.size).toBe(6);
  expect((await f.admin("reconcile")).body).toMatchObject({ admission: "fenced", reconciled: true });
  expect(f.engine.containers.size).toBe(0);
  expect(f.engine.volumes.size).toBe(6);
  error(await f.admin("admit"), 503, "FENCED");
  expect((await f.admin("canaries", { sessions: ["A", "B"] })).body.admission).toBe("canaries");
  expect((await f.invoke("end", { session: "A", state: a })).status).toBe(200);
  expect((await f.invoke("end", { session: "B", state: b })).status).toBe(200);
  expect((await f.admin("admit")).body.admission).toBe("open");
});

it.each(["createVolume", "createWorker"])("fences and refuses drain on an unresolved %s without touching known workers", async (fault) => {
  const f = await fixture();
  await f.open();
  await f.first("known");
  const known = f.worker("known");
  f.engine.faults[fault] = true;
  error(await f.invoke("start", { session: "unproved", template: template() }), 503, "INDETERMINATE");
  const workers = [...f.engine.containers.values()];
  const volumes = [...f.engine.volumes.values()];
  error(await f.admin("drain"), 503, "INDETERMINATE");
  expect((await f.admin("status")).body).toMatchObject({ admission: "fenced", reconciled: false });
  error(await f.admin("admit"), 503, "FENCED");
  expect([...f.engine.containers.values()]).toEqual(workers);
  expect([...f.engine.volumes.values()]).toEqual(volumes);
  expect(known.State.Running).toBe(true);
  await f.offline();
  const snapshot = readInventory(f);
  expect(snapshot.status).toBe(0);
  expect(snapshot.records.at(-1)).toEqual({ type: "complete", records: 2 });
  expect(snapshot.records.find(({ row }) => row?.hash === hashFor(f, "unproved"))).toMatchObject({ row:
    fault === "createWorker" ? { worker: { stage: "intent", id: null } } : { volume: "intent" },
  });
});

it("refuses unknown target objects whether found by scoped name or labels", async () => {
  const f = await fixture();
  await f.open();
  await f.first("A");
  const worker = f.worker("A");
  const byName = f.engine.foreign(worker.Name.slice(1).replace(hashFor(f, "A"), hashFor(f, "unknown")));
  error(await f.admin("drain"), 409, "OWNERSHIP");
  expect(f.engine.containers.get(byName.Id)).toBe(byName);
  f.engine.containers.delete(byName.Id);
  const renamed = f.engine.foreign("unrelated-name");
  renamed.Config.Labels = worker.Config.Labels;
  error(await f.admin("drain"), 409, "OWNERSHIP");
  expect(f.engine.containers.get(renamed.Id)).toBe(renamed);
  expect(worker.State.Running).toBe(true);
});

it("refuses a consumer that appears after stopping a worker", async () => {
  const f = await fixture();
  await f.open();
  await f.first("A");
  const workspace = f.workspace("A");
  let foreign;
  f.engine.faults.workerRemoved = () => { foreign = f.engine.foreign("late-consumer", workspace.Name); };
  error(await f.admin("drain"), 409, "OWNERSHIP");
  expect((await f.admin("status")).body).toMatchObject({ admission: "fenced", active: 0, reconciled: false });
  expect(f.engine.containers.get(foreign.Id)).toBe(foreign);
  expect(f.workspace("A")).toBe(workspace);
});

it.each(["pauseVolume", "pauseList"])("bounds drain while %s is stalled and leaves admission fenced", async (fault) => {
  const f = await fixture({ drainMs: 350 });
  await f.open();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.engine.faults[fault] = (filters) => {
    if (fault === "pauseList" && !filters.name) return;
    entered.resolve();
    return release.promise;
  };
  const birth = fault === "pauseVolume" ? f.first("A") : undefined;
  try {
    if (birth) await entered.promise;
    const drain = f.admin("drain");
    if (!birth) await entered.promise;
    const fenced = await eventually(async () => {
      const { body } = await f.admin("status");
      return body.admission === "fenced" && body;
    }, 350);
    expect(fenced).toMatchObject({ admission: "fenced", reconciled: false });
    error(await drain, 503, "INDETERMINATE");
  } finally {
    release.resolve();
    f.engine.faults[fault] = null;
  }
  await birth;
  error(await f.invoke("start", { session: "B", template: template() }), 503, "FENCED");
  await f.open();
  expect(f.worker("A")).toBeUndefined();
});

it.each(["creating", "ending"])("contains an incomplete %s row without adopting it on reconcile", async (phase) => {
  const f = await fixture();
  await f.open();
  if (phase === "creating") {
    f.engine.faults.startWorker = true;
    error(await f.invoke("start", { session: "A", template: template() }), 503, "INDETERMINATE");
    expect(f.worker("A")).toBeDefined();
  } else {
    const state = await f.first("A");
    f.engine.faults.blockedDelete = true;
    error(await f.invoke("end", { session: "A", state }), 503, "INDETERMINATE");
  }
  const workspace = f.workspace("A");
  await f.restart();
  await f.open();
  error(await f.invoke("start", { session: "A", template: template() }), phase === "creating" ? 503 : 404,
    phase === "creating" ? "INDETERMINATE" : "GONE");
  error(await f.admin("drain"), 409, "INCOMPLETE");
  expect(f.worker("A")).toBeUndefined();
  expect(f.workspace("A")).toBe(workspace);
  await f.offline();
  const { status, records } = readInventory(f);
  expect(status).toBe(0);
  expect(records[1]).toMatchObject({ type: "session", row: {
    hash: hashFor(f, "A"), phase, birth: workspace.Labels["dev.eden.birth"], volume: "created",
    worker: { stage: "removed", id: expect.stringMatching(/^[a-f0-9]{64}$/u) },
  } });
  expect(records[2]).toEqual({ type: "complete", records: 1 });
});

it("does not reseed a failed birth and allows explicit end before starting a new session", async () => {
  const f = await fixture();
  await f.open();
  f.engine.faults.writeFiles = true;
  error(await f.invoke("start", { session: "A", template: template() }), 422, "IO");
  f.engine.faults.writeFiles = false;
  await f.open();
  const retry = await f.invoke("start", { session: "A", template: template() });
  error(retry, 503, "INDETERMINATE");
  expect(retry.body.error.message).toContain("End the incomplete session and start a new Eve session.");
  expect((await f.invoke("end", { session: "A", state: null })).status).toBe(200);
  expect(f.workspace("A")).toBeUndefined();
  error(await f.invoke("start", { session: "A", template: template() }), 404, "GONE");
  expect(await f.first("B")).toMatchObject({ version: 1 });
});

it("proves two ended canary births at the fenced epoch, including absence by exact worker ID", async () => {
  const f = await fixture();
  expect((await f.admin("reconcile")).status).toBe(200);
  expect((await f.admin("canaries", { sessions: ["A", "B"] })).status).toBe(200);
  const a = await f.first("A");
  const b = await f.first("B");
  const ids = [f.worker("A").Id, f.worker("B").Id];
  const births = [a.handle, b.handle];
  error(await f.admin("promotion"), 503, "FENCED");
  await f.invoke("end", { session: "A", state: a });
  await f.invoke("end", { session: "B", state: b });
  const { body: fenced } = await f.admin("fence");
  const proof = await f.admin("promotion");
  expect(proof).toMatchObject({ status: 200, body: {
    version: 1, ...fenced, canaries: ["A", "B"].map((session, i) => ({
      hash: hashFor(f, session), phase: "ended", volume: "removed", birth: births[i],
      worker: { id: ids[i], stage: "removed", imageId: workerImage, proxyBirth: null },
    })),
  } });
  expect((await f.admin("status")).body).toEqual(fenced);
  const unrelated = f.engine.foreign("unrelated-name");
  f.engine.containers.delete(unrelated.Id);
  f.engine.containers.set(ids[0], { ...unrelated, Id: ids[0] });
  error(await f.admin("promotion"), 409, "OWNERSHIP");
  expect(f.engine.containers.has(ids[0])).toBe(true);
  expect((await f.admin("status")).body).toEqual(fenced);
  f.engine.containers.delete(ids[0]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.engine.faults.pauseList = (filters) => {
    if (!filters.name) return;
    entered.resolve();
    return release.promise;
  };
  const stale = f.admin("promotion");
  await entered.promise;
  const drain = f.admin("drain");
  try {
    await eventually(async () => !(await f.admin("status")).body.reconciled);
  } finally {
    release.resolve();
  }
  error(await stale, 409, "BUSY");
  expect((await drain).body.epoch).toBeGreaterThan(fenced.epoch);
});

it("does not count cleanup of an unopened canary as a promotion proof", async () => {
  const f = await fixture();
  await f.admin("reconcile");
  await f.admin("canaries", { sessions: ["A", "B"] });
  const a = await f.first("A");
  expect((await f.invoke("end", { session: "A", state: a })).status).toBe(200);
  expect((await f.invoke("end", { session: "B", state: null })).status).toBe(200);
  await f.admin("fence");
  error(await f.admin("promotion"), 503, "INDETERMINATE");
});

it("reports disk pressure through the private check without stopping a worker", async () => {
  let available = true;
  const f = await fixture({ disk: async () => available, sweepMs: 60_000 });
  await f.open();
  await f.first("A");
  const worker = f.worker("A");
  const before = (await f.admin("status")).body;
  expect(await f.admin("disk")).toEqual({ status: 200, body: { version: 1, minBytes: 1_073_741_824, minInodes: 16_384 } });
  available = false;
  error(await f.admin("disk"), 507, "DISK");
  error(await f.invoke("disk", {}), 400, "POLICY");
  error(await f.invoke("promotion", {}), 400, "POLICY");
  expect((await f.admin("status")).body).toEqual(before);
  expect(f.worker("A")).toBe(worker);
  expect(worker.State.Running).toBe(true);
});

it("admits on a filesystem without inode totals but still enforces bytes and reported inode counts", async () => {
  const stats = { bsize: 4096n, bavail: 262_144n, files: 0n, ffree: 0n };
  const f = await fixture({ disk: () => diskAvailable("", async () => stats), sweepMs: 60_000 });
  await f.open();
  expect((await f.admin("disk")).status).toBe(200);
  const a = await f.first("A");
  stats.bavail--;
  error(await f.admin("disk"), 507, "DISK");
  error(await f.invoke("resume", { session: "A", state: a }), 507, "DISK");
  stats.bavail++;
  stats.files = 65_536n;
  stats.ffree = 16_383n;
  error(await f.admin("disk"), 507, "DISK");
  error(await f.invoke("start", { session: "B", template: template() }), 507, "DISK");
  expect(f.workspace("B")).toBeUndefined();
  stats.ffree++;
  expect((await f.admin("disk")).status).toBe(200);
  await f.first("B");
});

it("streams a complete offline inventory beyond the workspace limit without modifying its evidence", async () => {
  const f = await fixture();
  await f.open();
  const a = await f.first("A");
  const worker = f.worker("A");
  for (let i = 0; i < 65; i++) expect((await f.invoke("end", { session: `never-${i}`, state: null })).status).toBe(200);
  await f.admin("fence");
  await f.admin("canaries", { sessions: ["B", "C"] });
  const b = await f.first("B");
  const ended = f.worker("B");
  await f.invoke("end", { session: "B", state: b });
  const { body: fenced } = await f.admin("fence");
  await f.offline();
  const files = await readdir(f.ledgerPath);
  const readEntries = () => Promise.all(files.map((file) => readFile(join(f.ledgerPath, file), "utf8")));
  const before = await readEntries();
  const inventory = readInventory(f);
  expect(inventory.status).toBe(0);
  expect(inventory.records[0]).toEqual({ type: "ledger", version: 1, identity: identityFor(f.config),
    epoch: fenced.epoch, admission: "fenced", canaries: [hashFor(f, "B"), hashFor(f, "C")] });
  expect(inventory.records).toEqual(expect.arrayContaining([
    { type: "session", row: expect.objectContaining({ hash: hashFor(f, "A"), phase: "ready", birth: a.handle,
      volume: "created", worker: expect.objectContaining({ stage: "created", id: worker.Id }) }) },
    { type: "session", row: expect.objectContaining({ hash: hashFor(f, "B"), phase: "ended", birth: b.handle,
      volume: "removed", worker: expect.objectContaining({ stage: "removed", id: ended.Id }) }) },
    { type: "session", row: { version: 1, hash: hashFor(f, "never-0"), birth: null,
      phase: "ended", templateKey: null, volume: null, worker: null } },
  ]));
  expect(inventory.records.at(-1)).toEqual({ type: "complete", records: 67 });
  expect(await readdir(f.ledgerPath)).toEqual(files);
  expect(await readEntries()).toEqual(before);
});

it("restarts fenced with committed receipts and preserves an interrupted write as evidence", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const pending = join(f.ledgerPath, `.pending-${"1".repeat(32)}`);
  const before = (await f.admin("status")).body;
  await f.offline();
  await writeFile(pending, '{"uncommitted":');
  await f.restart();
  const boot = (await f.admin("status")).body;
  expect(boot).toMatchObject({ admission: "fenced", reconciled: false });
  expect(boot.epoch).toBeGreaterThan(before.epoch);
  error(await f.invoke("resume", { session: "A", state }), 503, "FENCED");
  await f.open();
  expect((await f.invoke("readFile", { session: "A", state, path: "/workspace/born.txt" })).body).toEqual({ data: b64("first") });
  expect(await readFile(pending, "utf8")).toBe('{"uncommitted":');
});

it.each(["pending write", "malformed receipt", "non-string phase", "wrong identity", "missing identity"])(
  "never completes or initializes an offline inventory with %s", async (fault) => {
    const f = await fixture();
    await f.offline();
    let path = f.ledgerPath;
    const identity = identityFor(f.config);
    if (fault === "pending write") await writeFile(join(path, `.pending-${"1".repeat(32)}`), "");
    if (fault === "malformed receipt") await writeFile(join(path, `session-${"2".repeat(64)}.json`), '{"version":1}\n');
    if (fault === "non-string phase") {
      const hash = "2".repeat(64);
      await writeFile(join(path, `session-${hash}.json`), JSON.stringify({
        version: 1, hash, birth: "3".repeat(32), templateKey: "4".repeat(64), phase: ["ended"], volume: "removed", worker: null,
      }) + "\n");
    }
    if (fault === "wrong identity") identity.instance = "0".repeat(32);
    if (fault === "missing identity") {
      path = join(path, "empty");
      await mkdir(path);
    }
    const before = await readdir(path);
    const { status, records } = readInventory(f, identity, path);
    expect(status).toBe(1);
    expect(records.at(-1)).toMatchObject({ error: { code: code(fault === "wrong identity" ? "OWNERSHIP" : "INDETERMINATE") } });
    expect(records.some((record) => record.type === "complete")).toBe(false);
    expect(await readdir(path)).toEqual(before);
  },
);

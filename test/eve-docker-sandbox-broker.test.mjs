import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { b64, collect, command, digest, events, eventually, rpcAt, template } from "../validation/sandbox-docker/client.mjs";
import { serve } from "../packages/cli/sandbox-docker/broker.mjs";
import { engineId, fakeEngine, workerImage } from "../packages/cli/test/eve-docker-sandbox-fake.mjs";

const auth = "a".repeat(64);
const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

async function fixture(options = {}) {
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
    instance: "c".repeat(32), egress: "none", workerImageId: workerImage, proxyIpc: null,
  };
  const start = () => serve(config, auth, {
    ledgerPath, adminPath, socket, host: "127.0.0.1", port: 0, disk: async () => true, ...options,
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
    engine, rpc, invoke, admin, config,
    unauthorized: (op) => rpcAt(`http://127.0.0.1:${broker.port}`, "wrong")(op, null),
    restart: async () => { await broker.close(); broker = await start(); },
    open: async () => {
      expect((await admin("reconcile")).status).toBe(200);
      expect((await admin("admit")).body).toMatchObject({ admission: "open", reconciled: true });
    },
    first: async (session, value) => {
      const reply = await invoke("start", { session, template: template(value) });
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

it("authenticates before parsing and accepts only the local admission actions", async () => {
  const f = await fixture();
  const unauthorized = await f.unauthorized("start");
  error({ status: unauthorized.status, body: await unauthorized.json() }, 401, "UNAUTHORIZED");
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

it.each(["createVolume", "createWorker"])("does not adopt or delete anything after a lost %s reply", async (fault) => {
  const f = await fixture();
  await f.open();
  f.engine.faults[fault] = true;
  error(await f.invoke("start", { session: "A", template: template() }), 503, "INDETERMINATE");
  const volume = f.workspace("A");
  const worker = f.worker("A");
  expect(volume).toBeDefined();
  await f.restart();
  error(await f.admin("reconcile"), 503, "INDETERMINATE");
  error(await f.invoke("end", { session: "A", state: null }), 503, "FENCED");
  expect(f.workspace("A")).toBe(volume);
  expect(f.worker("A")).toBe(worker);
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

it("restarts fenced, verifies the engine, and reconciles a worker without reseeding", async () => {
  const f = await fixture();
  await f.open();
  const state = await f.first("A");
  const id = f.worker("A").Id;
  const before = (await f.admin("status")).body;
  await f.restart();
  const after = (await f.admin("status")).body;
  expect(after).toMatchObject({ admission: "fenced", reconciled: false });
  expect(after.epoch).toBeGreaterThan(before.epoch);
  error(await f.invoke("resume", { session: "A", state }), 503, "FENCED");
  f.engine.changeId("different-fake-engine");
  error(await f.admin("reconcile"), 409, "OWNERSHIP");
  expect(f.worker("A").Id).toBe(id);
  f.engine.changeId(engineId);
  await f.open();
  expect(f.worker("A")).toBeUndefined();
  expect((await f.invoke("resume", { session: "A", state })).body).toEqual({ state });
  expect(f.worker("A").Id).not.toBe(id);
  expect((await f.invoke("readFile", { session: "A", state, path: "/workspace/born.txt" })).body).toEqual({ data: b64("first") });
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

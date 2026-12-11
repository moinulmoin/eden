import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DockerEngine } from "../src/eve-docker-engine.js";
import {
  sandboxAdmin,
  sandboxExec,
  sandboxInventoryParser,
  sandboxOfflineEmpty,
  sandboxOfflineInventory,
  validateSandboxAdminResult,
  validateSandboxSessionRow,
  type SandboxInventorySink,
  type SandboxSessionRow,
} from "../src/eve-docker-sandbox-exec.js";
import * as resources from "../src/eve-docker-sandbox-resources.js";

const identity = { version: 1 as const, engineId: "engine-eden-sbx-EDEN-58", projectId: "a".repeat(64), environment: "preview" as const,
  name: "eden-sbx-eden-58-exec", instance: "b".repeat(32), egress: "none" as const };
const target = { projectId: identity.projectId, environment: identity.environment, name: identity.name, instance: identity.instance };
const common = { engineId: identity.engineId, identity: target, release: "c".repeat(32), imageId: `sha256:${"d".repeat(64)}`,
  platform: "linux/arm64" as const, imageEnvNames: ["NODE_VERSION", "PATH", "YARN_VERSION"] };
const containerId = "e".repeat(64);
const header = { type: "ledger", version: 1, identity, epoch: 4, admission: "fenced", canaries: [] };
const complete = (records: number) => ({ type: "complete", records });
const tombstone = (n = 1): SandboxSessionRow => ({ version: 1, hash: n.toString(16).padStart(64, "0"), birth: null, templateKey: null, phase: "ended", volume: null, worker: null });
const ended = (n = 1): SandboxSessionRow => ({ ...tombstone(n), birth: "1".repeat(32), templateKey: "2".repeat(64), volume: "removed",
  worker: { stage: "removed", birth: "3".repeat(32), imageId: `sha256:${"4".repeat(64)}`, proxyBirth: null, id: "5".repeat(63) + String(n) } });
const line = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const paths: string[] = [];

function engine(): DockerEngine {
  return { id: identity.engineId, socket: "unix:///eden-sbx-EDEN-58/exact.sock", assertPinned: vi.fn(async () => {}),
    read: async () => { throw new Error("unexpected read"); }, mutate: async () => { throw new Error("unexpected mutation"); },
    inspect: async <T>() => [false, 0] as T };
}

async function dockerScript(script: string) {
  const root = await mkdtemp(join(tmpdir(), "eden-sbx-EDEN-58-exec-")); paths.push(root);
  await writeFile(join(root, "docker"), `#!${process.execPath}\n${script}\n`);
  await chmod(join(root, "docker"), 0o755);
  vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
}

function receipt(spec: resources.SandboxResourceSpec, id = containerId): resources.SandboxResourceReceipt {
  return resources.validateSandboxResourceReceipt({ version: 1, spec, specDigest: resources.sandboxSpecDigest(spec), id: spec.kind === "volume" ? spec.name : id,
    state: spec.kind === "container" ? { running: false, restart: "no", networkIds: spec.networks.map((network) => network.id).sort() } : null });
}

function helper(operation: "inventory" | "empty") {
  const volume = receipt(resources.sandboxVolumeSpec({ engineId: identity.engineId, identity: target, role: "ledger", birth: "f".repeat(32) }));
  return receipt(resources.sandboxOfflineHelperSpec({ ...common, operation, volume, probeNonce: "0".repeat(32) }));
}

function broker() {
  const control = receipt(resources.sandboxNetworkSpec({ engineId: identity.engineId, identity: target, role: "control", birth: "0".repeat(32) }), "1".repeat(64));
  const ledger = receipt(resources.sandboxVolumeSpec({ engineId: identity.engineId, identity: target, role: "ledger", birth: "2".repeat(32) }));
  return { ...receipt(resources.sandboxBrokerSpec({ ...common, control, ledger, config: { ...identity, workerImageId: `sha256:${"3".repeat(64)}`, proxyIpc: null } })),
    state: { running: true, restart: "no" as const, networkIds: [control.id] } };
}

function sink(): SandboxInventorySink & { events: unknown[] } {
  const events: unknown[] = [];
  const hashes = new Set<string>();
  return { events, async writeHeader(value) { events.push(value); }, async writeUniqueSession(value) {
    if (hashes.has(value.hash)) throw new Error("synthetic-private-path-secret");
    hashes.add(value.hash); events.push(value);
  }, async complete(value) { events.push(value); } };
}

afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe("bounded pinned Docker exec", () => {
  it("observes stdin EOF and the actual exit code without putting values or ambient client settings in argv", async () => {
    await dockerScript(`let input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({args:process.argv.slice(2),stdin:input==='synthetic-private-secret',ambient:process.env.MODEL_KEY??null,context:process.env.DOCKER_CONTEXT??null,proxy:process.env.HTTP_PROXY??null}));process.exitCode=7;});`);
    vi.stubEnv("MODEL_KEY", "synthetic-private-secret"); vi.stubEnv("DOCKER_CONTEXT", "foreign"); vi.stubEnv("HTTP_PROXY", "synthetic-proxy-secret");
    const pinned = engine();
    const result = await sandboxExec(pinned, containerId, { command: ["node", "/fixed.mjs"], stdin: "synthetic-private-secret", timeoutMs: 1000, maxOutputBytes: 1024 });
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout)).toEqual({ args: ["--host", pinned.socket, "exec", "--interactive", containerId, "node", "/fixed.mjs"], stdin: true, ambient: null, context: null, proxy: null });
    expect(pinned.assertPinned).toHaveBeenCalledTimes(2);
  });

  it.each(["overflow", "timeout", "utf8", "pin"])("refuses %s with a stable error and no raw output", async (kind) => {
    const pinned = engine();
    const script = kind === "timeout" ? "process.stdin.resume();setTimeout(()=>{},10000);" : kind === "utf8" ? "process.stdin.resume();process.stdout.write(Buffer.from([255]));" :
      "process.stdin.resume();process.stderr.write('synthetic-private-secret');process.stdout.write('synthetic-private-secret'.repeat(1000));";
    await dockerScript(script);
    if (kind === "pin") vi.mocked(pinned.assertPinned).mockResolvedValueOnce().mockRejectedValueOnce(new Error("synthetic-private-secret"));
    let failure: any;
    try { await sandboxExec(pinned, containerId, { command: ["node", "/fixed.mjs"], stdin: "", timeoutMs: kind === "timeout" ? 25 : 1000, maxOutputBytes: kind === "pin" ? 64000 : kind === "utf8" ? 1024 : 32 }); }
    catch (error) { failure = error; }
    expect(failure).toMatchObject({ code: "DEPLOY_INDETERMINATE", remediation: expect.any(String) });
    expect(JSON.stringify(failure)).not.toContain("synthetic-private-secret");
  });
});

describe("strict broker admin evidence", () => {
  it("returns typed epochs and versions and rejects impossible operation-specific shapes", () => {
    const status = { epoch: 6, admission: "fenced", reconciled: true, active: 0 };
    expect(validateSandboxAdminResult("drain", status, "none")).toEqual(status);
    expect(validateSandboxAdminResult("disk", { version: 1, minBytes: 1073741824, minInodes: 16384 }, "none")).toMatchObject({ version: 1 });
    const proof = { version: 1, ...status, canaries: [ended(1), ended(2)] };
    expect(validateSandboxAdminResult("promotion", proof, "none")).toEqual(proof);
    for (const value of [{ ...status, extra: true }, { ...status, epoch: 0 }, { ...status, active: 7 }, { ...status, admission: "open", reconciled: false }]) {
      expect(() => validateSandboxAdminResult("status", value, "none")).toThrow();
    }
    expect(() => validateSandboxAdminResult("admit", status, "none")).toThrow();
    expect(() => validateSandboxAdminResult("promotion", { ...proof, canaries: [tombstone(), ended(2)] }, "none")).toThrow();
    expect(() => validateSandboxAdminResult("promotion", { ...proof, canaries: [ended(1), ended(1)] }, "none")).toThrow();
  });

  it("runs admin outside engine.mutate, supplies canaries only on stdin, and sanitizes wire errors", async () => {
    const current = broker();
    const inspect = vi.fn(async () => current);
    vi.spyOn(resources, "sandboxResourceOperations").mockReturnValue({ inspect } as any);
    await dockerScript(`let body='';process.stdin.on('data',x=>body+=x);process.stdin.on('end',()=>{if(process.argv.includes('synthetic-session'))process.exit(9);if(JSON.parse(body).sessions[0]!=='synthetic-session')process.exit(8);process.stdout.write(JSON.stringify({epoch:7,admission:'canaries',reconciled:true,active:0})+'\\n');});`);
    expect(await sandboxAdmin(engine(), current, "canaries", ["synthetic-session"])).toEqual({ epoch: 7, admission: "canaries", reconciled: true, active: 0 });
    expect(inspect).toHaveBeenCalledTimes(2);
    await dockerScript(`process.stdin.resume();process.stdout.write(JSON.stringify({error:{code:'EVE_DOCKER_SANDBOX_INCOMPLETE',message:'synthetic-private-secret',remediation:'synthetic-private-secret'}})+'\\n');process.exitCode=1;`);
    await expect(sandboxAdmin(engine(), current, "drain")).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_INCOMPLETE", message: "The sandbox broker proved a contained but incomplete birth." });
    await dockerScript(`process.stdin.resume();process.stdout.write(JSON.stringify({epoch:8,admission:'fenced',reconciled:true,active:0})+'\\n');process.exitCode=1;`);
    await expect(sandboxAdmin(engine(), current, "status")).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
  });

  it("bounds even the first unanswered admin status exec by the caller's abort deadline", async () => {
    const current = broker();
    vi.spyOn(resources, "sandboxResourceOperations").mockReturnValue({ inspect: async () => current } as any);
    await dockerScript("process.stdin.resume();setInterval(()=>{},1000);");
    const start = performance.now();
    await expect(sandboxAdmin(engine(), current, "status", undefined, AbortSignal.timeout(100))).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("bounded complete offline inventory", () => {
  it("streams tombstones to the durable callback without a retained-workspace cap and commits only after EOF and exit 0", async () => {
    let count = 0;
    let committed = false;
    const output: SandboxInventorySink = { async writeHeader(value) { expect(value.identity).toEqual(identity); }, async writeUniqueSession() { count++; }, async complete(value) { expect(value.records).toBe(count); committed = true; } };
    const parser = sandboxInventoryParser(identity, output);
    await parser.write(line(header));
    for (let n = 1; n <= 2048; n++) {
      const record = line({ type: "session", row: tombstone(n) });
      await parser.write(record.subarray(0, 17)); await parser.write(record.subarray(17));
    }
    await parser.write(line(complete(count)));
    expect(committed).toBe(false);
    expect(await parser.finish(0)).toEqual(complete(2048));
    expect(committed).toBe(true);
  });

  it.each(["missing-complete", "wrong-count", "nonzero-exit", "missing-newline", "after-complete", "duplicate", "extra-field", "invalid-utf8", "oversized", "wire-prefix", "noncanonical"])("never commits a refused %s prefix", async (failure) => {
    const output = sink();
    const parser = sandboxInventoryParser(identity, output);
    await parser.write(line(header));
    const record = { type: "session", row: tombstone() };
    await parser.write(line(record));
    try {
      if (failure === "wrong-count") await parser.write(line(complete(2)));
      else if (failure === "after-complete") await parser.write(Buffer.concat([line(complete(1)), line(record)]));
      else if (failure === "duplicate") await parser.write(line(record));
      else if (failure === "extra-field") await parser.write(line({ ...complete(1), token: "synthetic-private-secret" }));
      else if (failure === "invalid-utf8") await parser.write(Buffer.from([255, 10]));
      else if (failure === "oversized") await parser.write(Buffer.alloc(8193, 32));
      else if (failure === "wire-prefix") await parser.write(line({ error: { code: "EVE_DOCKER_SANDBOX_INDETERMINATE", message: "synthetic-private-secret", remediation: "synthetic-private-secret" } }));
      else if (failure === "noncanonical") await parser.write(Buffer.from(' {"type":"complete","records":1}\n'));
      else if (failure === "missing-newline") await parser.write(Buffer.from(JSON.stringify(complete(1))));
      else if (failure !== "missing-complete") await parser.write(line(complete(1)));
      await parser.finish(failure === "nonzero-exit" ? 1 : 0);
      expect.fail("invalid stream committed");
    } catch (error) {
      expect(error).toMatchObject({ code: "DEPLOY_INDETERMINATE", remediation: expect.any(String) });
      expect(JSON.stringify(error)).not.toContain("synthetic-private-secret");
    }
    expect(output.events.some((event: any) => event.type === "complete")).toBe(false);
  });

  it("strictly validates stages while preserving unresolved intents as non-authorizing rows", async () => {
    const creating = { ...ended(), phase: "creating", volume: "intent", worker: null };
    expect(validateSandboxSessionRow(creating, "none")).toEqual(creating);
    for (const bad of [{ ...creating, worker: ended().worker }, { ...tombstone(), phase: "ready" }, { ...ended(), worker: { ...ended().worker, id: null } },
      { ...ended(), worker: { ...ended().worker, proxyBirth: "f".repeat(32) } }]) expect(() => validateSandboxSessionRow(bad, "none")).toThrow();
    const output = sink();
    const parser = sandboxInventoryParser(identity, output);
    await parser.write(line(header));
    for (let n = 1; n <= 66; n++) await parser.write(line({ type: "session", row: { ...creating, hash: tombstone(n).hash } }));
    await expect(parser.write(line({ type: "session", row: { ...creating, hash: tombstone(67).hash } }))).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
  });

  it("requires independent stopped-helper exit readback and never accepts a complete-looking failed export", async () => {
    const current = helper("inventory");
    vi.spyOn(resources, "sandboxResourceOperations").mockReturnValue({ inspect: async () => current } as any);
    const bytes = Buffer.concat([line(header), line({ type: "session", row: tombstone() }), line(complete(1))]).toString("base64");
    await dockerScript(`process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(Buffer.from('${bytes}','base64')));`);
    const output = sink();
    expect(await sandboxOfflineInventory(engine(), current, identity, output)).toEqual(complete(1));
    expect(output.events.at(-1)).toEqual(complete(1));
    const failed = engine(); failed.inspect = async <T>() => [false, 1] as T;
    const refused = sink();
    await expect(sandboxOfflineInventory(failed, current, identity, refused)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
    expect(refused.events.some((event: any) => event.type === "complete")).toBe(false);
  });

  it("requires a strict successful empty-ledger helper result", async () => {
    const current = helper("empty");
    vi.spyOn(resources, "sandboxResourceOperations").mockReturnValue({ inspect: async () => current } as any);
    await dockerScript(`process.stdin.resume();process.stdout.write(JSON.stringify({version:1,empty:true})+'\\n');`);
    expect(await sandboxOfflineEmpty(engine(), current)).toEqual({ version: 1, empty: true });
    await dockerScript(`process.stdin.resume();process.stdout.write(JSON.stringify({version:1,empty:true,extra:'synthetic-private-secret'})+'\\n');`);
    await expect(sandboxOfflineEmpty(engine(), current)).rejects.toMatchObject({ code: "DEPLOY_INDETERMINATE" });
  });
});

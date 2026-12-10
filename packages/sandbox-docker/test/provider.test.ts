import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxSession } from "eve/sandbox";
import { defineSandboxProvider, SandboxSessionGoneError, type SandboxPrepareContext, type SandboxSessionContext } from "eve/sandbox/provider";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, expect, test, vi } from "vitest";
import { EdenDockerSandbox } from "../src/index.js";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));
vi.mock("eve/sandbox/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("eve/sandbox/provider")>();
  return { ...actual, defineSandboxProvider: vi.fn(actual.defineSandboxProvider) };
});

const token = "0".repeat(64);
const session = { session: { id: "test-session" }, kind: "session" } as SandboxSessionContext;
const state = { version: 1, handle: "a".repeat(32) };
const processId = "9".repeat(32);
const templateKey = "8".repeat(64);
const fixture = { provider: "eden-docker", version: 1, templateKey, egress: "none", seeds: [] };
const cleanup: Array<() => Promise<void>> = [];
const provider = vi.mocked(defineSandboxProvider).mock.calls[0]![0].environment({});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const close of cleanup.splice(0)) await close();
});

const send = (response: ServerResponse, body: unknown, status = 200) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};
const notFound = (response: ServerResponse, code = "GONE", status = 404) =>
  send(response, { error: { code: `EVE_DOCKER_SANDBOX_${code}`, message: "fixture", remediation: "fixture" } }, status);
const event = (response: ServerResponse, message: unknown) => response.write(`${JSON.stringify(message)}\n`);

async function withBroker(
  handle: (operation: string, body: Record<string, unknown>, response: ServerResponse, request: IncomingMessage) => void,
) {
  const calls: Array<{ operation: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.headers.authorization !== `Bearer ${token}` ||
      request.headers["content-type"] !== "application/json" || !request.url?.startsWith("/v1/")) {
      send(response, {}, 401);
      return;
    }
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const operation = request.url.slice(4);
      calls.push({ operation, body });
      handle(operation, body, response, request);
    } catch {
      send(response, {}, 500);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing fake broker port.");
  vi.stubEnv("EDEN_SANDBOX_BROKER_URL", `http://127.0.0.1:${address.port}`);
  vi.stubEnv("EDEN_SANDBOX_BROKER_TOKEN", token);
  return calls;
}

test("refuses authored prepare, images, timeouts or tool-session options before Eve can consume them", () => {
  const prepare = vi.fn<(session: SandboxSession) => void>();
  for (const value of [{ prepare }, { image: "test" }, { idleTimeoutMs: 0 }, { toolSessions: true }, { egress: "all" }]) {
    expect(() => EdenDockerSandbox.environment(value as never)).toThrow("EVE_DOCKER_SANDBOX_POLICY");
  }
  expect(prepare).not.toHaveBeenCalled();
  expect(EdenDockerSandbox.environment({ egress: "registries" }).provider).toBe("eden-docker");
});

test("prepares workspace and skills without a broker, and passes the same descriptor on birth", async () => {
  vi.stubEnv("EDEN_SANDBOX_BROKER_URL", undefined);
  vi.stubEnv("EDEN_SANDBOX_BROKER_TOKEN", undefined);
  const storagePath = await mkdtemp(join(tmpdir(), "eden-provider-"));
  cleanup.push(() => rm(storagePath, { recursive: true, force: true }));
  const context: SandboxPrepareContext = {
    files: { list: async () => [], read: async () => new Uint8Array(), readText: async () => "" },
    isEmpty: false,
    storagePath,
    log: () => undefined,
    resolveProjectPath: (path) => join(storagePath, path),
    resourcesDirectory: async () => undefined,
    templateKey: () => templateKey,
    async populate(connection) {
      const process = await connection.spawn({ command: `printf '%s\\n' "$HOME"`, env: {}, workingDirectory: connection.workspaceRoot! });
      const home = (await new Response(process.stdout).text()).trim();
      await connection.writeFiles({ files: [
        { path: `${connection.workspaceRoot}/hello.txt`, content: Buffer.from("hello\n") },
        { path: `${home}/.agents/skills/sample/SKILL.md`, content: Buffer.from("Skill") },
      ] });
    },
  };
  const artifact = await provider.prepare(context);
  expect(artifact).toEqual({ ...fixture, seeds: [
    expect.objectContaining({ root: "skills", path: "sample/SKILL.md", size: 5, data: "U2tpbGw=" }),
    { root: "workspace", path: "hello.txt", size: 6, data: "aGVsbG8K", sha256: "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03" },
  ] });
  const descriptor = await readFile(join(storagePath, "eden-docker/templates", templateKey, "descriptor.json"), "utf8");
  expect(JSON.parse(descriptor)).toEqual(artifact);
  const seeded = new Map<string, string>();
  const calls = await withBroker((operation, body, response) => {
    if (operation === "start") {
      const template = body.template as Awaited<ReturnType<typeof provider.prepare>>;
      for (const { root, path, data } of template.seeds) {
        seeded.set(root === "workspace" ? `/workspace/${path}` : `/workspace/.home/.agents/skills/${path}`, data);
      }
      send(response, { state });
    } else {
      send(response, { data: seeded.get(String(body.path)) ?? null });
    }
  });
  const opened = await provider.start(session, undefined, artifact);
  expect(opened.state).toEqual(state);
  expect(calls[0]).toEqual({ operation: "start", body: { session: session.session.id, template: artifact } });
  expect(await opened.connection.readFile({ path: "/workspace/hello.txt" })).toEqual(Buffer.from("hello\n"));
  expect(await opened.connection.readFile({ path: "/workspace/.home/.agents/skills/sample/SKILL.md" })).toEqual(Buffer.from("Skill"));
  await expect(provider.prepare({
    ...context,
    populate: (connection) => connection.writeFiles({ files: [
      { path: `${connection.workspaceRoot}/.home/.agents/skills/pretend.txt`, content: Buffer.of(1) },
    ] }),
  })).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_POLICY" });
});

test("keeps binary attachment paths and the same birth across stop, idle and resume", async () => {
  const files = new Map<string, unknown>();
  const calls = await withBroker((operation, body, response) => {
    if (operation === "start" || operation === "resume") send(response, { state });
    else if (operation === "writeFiles") {
      for (const file of body.files as Array<{ path: string; data: string }>) files.set(file.path, file.data);
      send(response, {});
    } else if (operation === "readFile") {
      if (body.path === "/workspace/.eve/attachments") notFound(response, "IO", 422);
      else send(response, { data: files.get(String(body.path)) ?? null });
    } else if (operation === "removePath") {
      files.delete(String(body.path));
      send(response, {});
    } else send(response, {});
  });
  const original = await provider.start(session, undefined, fixture);
  const path = "/workspace/.eve/attachments/upload.bin";
  const content = Buffer.from([0, 255, 24, 128]);
  await original.connection.writeFiles({ files: [{ path, content }] });
  await original.connection.stop();
  await provider.onSessionIdle?.(session, original.state, {});
  const resumed = await provider.resume(session, fixture, original.state);
  expect(await resumed.readFile({ path })).toEqual(content);
  await expect(resumed.readFile({ path: "/workspace/.eve/attachments" })).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_IO" });
  await resumed.removePath({ path, force: true });
  expect(await resumed.readFile({ path })).toBeNull();
  await provider.onSessionEnd(session, null, { reason: "deleted" });
  expect(calls.map(({ operation }) => operation)).toEqual([
    "start", "writeFiles", "stop", "idle", "resume", "readFile", "readFile", "removePath", "readFile", "end",
  ]);
  for (const call of calls.slice(1, -1)) expect(call.body.state).toEqual(state);
  expect(calls.at(-1)?.body).toEqual({ session: session.session.id, state: null });
});

test("does not recreate data on ambiguous resume or admit keyed tool sessions", async () => {
  let status = 409;
  let code = "OWNERSHIP";
  const calls = await withBroker((_operation, _body, response) => {
    if (status === 200) send(response, { state: { version: 1, handle: "b".repeat(32) } });
    else notFound(response, code, status);
  });
  await expect(provider.resume(session, fixture, state)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_OWNERSHIP" });
  code = "GONE";
  await expect(provider.resume(session, fixture, state)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE" });
  status = 404;
  await expect(provider.resume(session, fixture, state)).rejects.toBeInstanceOf(SandboxSessionGoneError);
  status = 200;
  await expect(provider.resume(session, fixture, state)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE" });
  await expect(provider.start({ ...session, kind: "tool-session" }, undefined, fixture)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_POLICY" });
  expect(calls.map(({ operation }) => operation)).toEqual(["resume", "resume", "resume", "resume"]);
});

test("streams output independently, serializes bounded stdin, and kills only the named process", async () => {
  let active: ServerResponse | undefined;
  const calls = await withBroker((operation, body, response) => {
    if (operation === "start") send(response, { state });
    else if (operation === "spawn") {
      active = response;
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      event(response, { type: "started", process: processId });
      event(response, { type: "stderr", data: "d2Fybg==" });
    } else if (operation === "input") {
      send(response, {});
      if (body.eof === true && active !== undefined) event(active, { type: "stdout", data: "ZG9uZQ==" });
    } else if (operation === "kill" && active !== undefined) {
      send(response, {});
      event(active, { type: "exit", exitCode: 137 });
      active.end();
      active = undefined;
    } else notFound(response);
  });
  const { connection } = await provider.start(session, undefined, fixture);
  const command = await connection.spawn({ command: "cat", workingDirectory: "/workspace", env: {}, stdin: true });
  const input = command.stdin!.getWriter();
  await input.write(Buffer.alloc(65_537));
  await input.close();
  await command.kill();
  expect(await command.wait()).toEqual({ exitCode: 137 });
  expect(await new Response(command.stdout).text()).toBe("done");
  expect(await new Response(command.stderr).text()).toBe("warn");
  await command.kill();
  expect(calls.filter(({ operation }) => operation === "input").map(({ body }) =>
    [body.process, Buffer.from(String(body.data), "base64").length, body.eof])).toEqual([
    [processId, 65_536, false], [processId, 1, false], [processId, 0, true],
  ]);
  expect(calls.filter(({ operation }) => operation === "kill").map(({ body }) => body.process)).toEqual([processId, processId]);
});

test("keeps a quiet command running past the ambient HTTP body timeout", async () => {
  await withBroker((operation, _body, response) => {
    if (operation === "start") {
      send(response, { state });
      return;
    }
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    event(response, { type: "started", process: processId });
    const timer = setTimeout(() => {
      event(response, { type: "stdout", data: "ZG9uZQ==" });
      event(response, { type: "exit", exitCode: 0 });
      response.end();
    }, 2_000);
    response.once("close", () => clearTimeout(timer));
  });
  const previous = getGlobalDispatcher();
  const ambient = new Agent({ bodyTimeout: 20 });
  setGlobalDispatcher(ambient);
  cleanup.push(async () => {
    setGlobalDispatcher(previous);
    await ambient.destroy();
  });

  const { connection } = await provider.start(session, undefined, fixture);
  const command = await connection.spawn({ command: "quiet", workingDirectory: "/workspace", env: {} });
  await expect(command.wait()).resolves.toEqual({ exitCode: 0 });
  expect(await new Response(command.stdout).text()).toBe("done");
});

test("spawns through the broker when Node's global fetch is unavailable", async () => {
  await withBroker((operation, _body, response) => {
    if (operation === "start") {
      send(response, { state });
      return;
    }
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    event(response, { type: "started", process: processId });
    event(response, { type: "exit", exitCode: 42 });
    response.end();
  });
  const { connection } = await provider.start(session, undefined, fixture);
  vi.stubGlobal("fetch", () => Promise.reject(new Error("Node fetch unavailable")));
  const command = await connection.spawn({ command: "exit 42", workingDirectory: "/workspace", env: {} });
  expect(await command.wait()).toEqual({ exitCode: 42 });
});

test("does not follow a broker spawn redirect", async () => {
  const calls = await withBroker((operation, _body, response) => {
    if (operation === "start") send(response, { state });
    else if (operation === "spawn") {
      response.writeHead(307, { location: "/v1/redirected" });
      response.end();
    } else notFound(response);
  });
  const { connection } = await provider.start(session, undefined, fixture);
  await expect(connection.spawn({ command: "true", workingDirectory: "/workspace", env: {} }))
    .rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE" });
  expect(calls.map(({ operation }) => operation)).toEqual(["start", "spawn"]);
});

test("cancels a quiet command after started and closes the HTTP stream", async () => {
  let disconnected!: () => void;
  const closed = new Promise<void>((resolve) => { disconnected = resolve; });
  await withBroker((operation, _body, response) => {
    if (operation === "start") {
      send(response, { state });
      return;
    }
    response.once("close", disconnected);
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    event(response, { type: "started", process: processId });
  });
  const { connection } = await provider.start(session, undefined, fixture);
  const controller = new AbortController();
  const command = await connection.spawn({ command: "quiet", workingDirectory: "/workspace", env: {}, signal: controller.signal });
  controller.abort();
  await expect(command.wait()).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE" });
  await closed;
});

test("cancels before started and does not report exit zero for an incomplete stream", async () => {
  let requestArrived!: () => void;
  let disconnected!: () => void;
  const started = new Promise<void>((resolve) => { requestArrived = resolve; });
  const closed = new Promise<void>((resolve) => { disconnected = resolve; });
  const calls = await withBroker((operation, body, response) => {
    if (operation === "start") send(response, { state });
    else if (body.command === "slow") {
      response.once("close", disconnected);
      requestArrived();
    } else {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      event(response, { type: "started", process: processId });
      response.end();
    }
  });
  const { connection } = await provider.start(session, undefined, fixture);
  const controller = new AbortController();
  const running = connection.spawn({ command: "slow", workingDirectory: "/workspace", env: {}, signal: controller.signal });
  await started;
  controller.abort();
  await expect(running).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE" });
  await closed;
  const truncated = await connection.spawn({ command: "truncated", workingDirectory: "/workspace", env: {} });
  await expect(truncated.wait()).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE" });
  expect(calls.filter(({ operation }) => operation === "spawn")).toHaveLength(2);
});

test("does not report a write as successful after an invalid reply", async () => {
  const calls = await withBroker((operation, _body, response) => {
    send(response, operation === "start" ? { state } : { unexpected: true });
  });
  const { connection } = await provider.start(session, undefined, fixture);
  await expect(connection.writeFiles({
    files: [{ path: "/workspace/upload.bin", content: Buffer.of(1) }],
  })).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_INDETERMINATE", remediation: expect.any(String) });
  expect(calls.map(({ operation }) => operation)).toEqual(["start", "writeFiles"]);
});

test("waits a bounded time for a booting broker to admit, then fails with the fenced code", async () => {
  let fenced = 2;
  let booting = true;
  const calls = await withBroker((_operation, _body, response) => {
    if (fenced-- > 0) {
      if (booting) response.setHeader("retry-after", "3");
      notFound(response, "FENCED", 503);
    } else send(response, { state });
  });
  await expect(provider.resume(session, fixture, state)).resolves.toMatchObject({ workspaceRoot: "/workspace" });
  fenced = Infinity;
  await expect(provider.start(session, undefined, fixture)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_FENCED" });
  expect(calls.map(({ operation }) => operation)).toEqual([...Array(3).fill("resume"), ...Array(30).fill("start")]);
  expect(vi.mocked(delay).mock.calls).toEqual(Array(31).fill([3000]));
  booting = false;
  await expect(provider.start(session, undefined, fixture)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_FENCED" });
  expect(calls).toHaveLength(34);
});

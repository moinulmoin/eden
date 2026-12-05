import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  DOCKER_SANDBOX_CANARY_BINDING, DOCKER_SANDBOX_CANARY_HELPER, DOCKER_SANDBOX_CANARY_METADATA,
  dockerSandboxCanaryBuildStep, dockerSandboxCanaryExec, parseDockerSandboxCanaryVerdict,
  readDockerSandboxCanaryBuild, runDockerSandboxCanary,
  type DockerSandboxCanaryInput,
} from "../src/eve-docker-sandbox-canary.js";
import { verifyDockerSandboxBuild } from "../src/eve-docker-sandbox-build.js";

const cleanup: Array<() => Promise<unknown>> = [];
const running = new Set<ChildProcess>();
let fixtureRoot: string | undefined;
const COMPILE = ".output/.eve/compile";
const KEY = "a".repeat(64);
const SELECTION = { egress: "none", providerVersion: "0.17.1" } as const;
const SOURCE = `import { defineSandbox } from "eve/sandbox";
import { EdenDockerSandbox } from "@moinulmoin/eden-sandbox-docker";
export const environment = EdenDockerSandbox.environment();
export default defineSandbox(() => environment.open());
`;
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

beforeAll(async () => {
  fixtureRoot = await createFixtureRoot();
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  for (const child of running) child.kill("SIGKILL");
  await Promise.all([...running].map((child) => once(child, "close")));
});

afterAll(async () => {
  if (fixtureRoot !== undefined) await rm(fixtureRoot, { recursive: true, force: true });
});

async function put(root: string, path: string, value: string | object) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof value === "string" ? value : JSON.stringify(value));
}

async function createFixtureRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-compiled-canary-")));
  const eve = await realpath(fileURLToPath(new URL("../../sandbox-docker/node_modules/eve", import.meta.url)));
  await cp(eve, join(root, "node_modules/eve"), { recursive: true });
  const manifest = JSON.parse(await readFile(join(eve, "package.json"), "utf8"));
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    const dependency = await realpath(join(eve, "..", name)).catch(() => undefined);
    if (dependency === undefined) continue;
    const path = join(root, "node_modules", name);
    await mkdir(dirname(path), { recursive: true });
    await symlink(dependency, path);
  }
  const provider = "node_modules/@moinulmoin/eden-sandbox-docker";
  await put(root, `${provider}/package.json`, {
    name: "@moinulmoin/eden-sandbox-docker", version: "0.17.1", type: "module", exports: "./dist/index.js",
  });
  for (const name of ["index", "rpc", "errors", "record-seeds"]) {
    const input = await readFile(new URL(`../../sandbox-docker/src/${name}.ts`, import.meta.url), "utf8");
    await put(root, `${provider}/dist/${name}.js`, (await transform(input, { loader: "ts", format: "esm" })).code);
  }
  await put(root, "node_modules/@workflow/world-postgres/package.json", { name: "@workflow/world-postgres", version: "5.5.2" });
  return root;
}

async function fixture(source = SOURCE, seedPaths: readonly string[] = ["seed.txt"]) {
  const root = fixtureRoot!;
  for (const path of [".output", ".eve", "agent"]) await rm(join(root, path), { recursive: true, force: true });
  await put(root, "package.json", { name: "compiled-canary-fixture", type: "module" });
  await put(root, "agent/compiler-selected.ts", source);
  await put(root, `${COMPILE}/compiled-agent-manifest.json`, {
    appRoot: "/workspace", version: 57, config: { experimental: { workflow: { world: "@workflow/world-postgres" } } },
    bindings: { captured: { backing: { kind: "filesystem", sourcePath: "/workspace/agent/compiler-selected.ts" } } },
    sandbox: {
      sourceId: "captured", logicalPath: "sandbox.ts", exportName: "default", environmentExportName: "environment",
      providerName: "eden-docker", revisionHash: digest(Buffer.concat([Buffer.from("sandbox-source\0"), Buffer.from(source)])),
    },
    workspaceResourceRoot: { logicalPath: "", rootEntries: [] }, subagents: [],
  });
  const content = "prepared seed\n";
  const artifact = {
    provider: "eden-docker", version: 1, templateKey: KEY, egress: "none",
    seeds: seedPaths.map((path) => ({
      root: "workspace", path, size: Buffer.byteLength(content), sha256: digest(content), data: Buffer.from(content).toString("base64"),
    })),
  };
  await put(root, `${COMPILE}/sandbox-prepared-artifacts.json`, {
    kind: "eve-sandbox-prepared-artifacts", version: 2, entries: [{ nodeId: "__root__", providerName: "eden-docker", artifact }],
  });
  await put(root, `.eve/sandbox-cache/eden-docker/templates/${KEY}/descriptor.json`, artifact);
  await put(root, `${COMPILE}/module-map.mjs`, 'throw new Error("unrelated-agent-must-not-load");');
  await put(root, DOCKER_SANDBOX_CANARY_HELPER, await readFile(new URL("../sandbox-docker/canary.mjs", import.meta.url), "utf8"));
  return root;
}

async function helper(root: string, input: unknown, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [join(root, DOCKER_SANDBOX_CANARY_HELPER)], {
    cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ["pipe", "pipe", "pipe"],
  });
  running.add(child);
  child.once("close", () => running.delete(child));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (bytes) => { stdout += bytes; if (stdout.length > 8192) child.kill(); });
  child.stderr.on("data", (bytes) => { stderr += bytes; if (stderr.length > 8192) child.kill(); });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  try {
    const [exitCode] = await once(child, "close");
    return { stdout, stderr, exitCode: exitCode as number };
  } finally { clearTimeout(timer); }
}

async function materialized(source = SOURCE, seedPaths?: readonly string[]) {
  const root = await fixture(source, seedPaths);
  const result = await helper(root, { version: 1, stage: "materialize", selection: SELECTION });
  expect(result.stderr).toBe("");
  expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({ ok: true, stage: "materialize", cleanup: "not-opened" });
  return { root, build: await readDockerSandboxCanaryBuild(root, SELECTION) };
}

async function broker(handler: (request: IncomingMessage, response: ServerResponse, body: any) => void) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    handler(request, response, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const sessions = () => [randomBytes(32).toString("hex"), randomBytes(32).toString("hex")] as const;
const witnesses = () => [
  { kind: "eve", address: "192.0.2.1", port: 8080 },
  { kind: "broker", address: "192.0.2.2", port: 17800 },
  { kind: "database", address: "192.0.2.3", port: 5432 },
  { kind: "gateway", address: "192.0.2.4", port: 17802, nonce: randomBytes(32).toString("hex") },
] as const;
const json = (response: ServerResponse, status: number, value: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
};
const wire = (suffix: string) => ({ error: { code: `EVE_DOCKER_SANDBOX_${suffix}`, message: "fixture-secret-exception", remediation: "fixture-secret-remediation" } });

describe("compiled Docker sandbox canary protocol", () => {
  test("materializes the compiler-selected namespace and dry-loads without a sandbox or unrelated modules", async () => {
    const { root, build } = await materialized(SOURCE.replace("() => environment.open()", '() => { throw new Error("selector-must-not-run-during-dry-load"); }'));
    const result = await helper(root, { version: 1, stage: "dry-load", build });
    expect(result.stderr).toBe("");
    expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toEqual({
      version: 1, ok: true, code: "EVE_DOCKER_SANDBOX_CANARY_READY", stage: "complete", cleanup: "not-opened",
    });
    expect(build.metadata).toMatchObject({ sourceId: "captured", sourcePath: "agent/compiler-selected.ts", exportName: "default", environmentExportName: "environment" });
    expect(digest(await readFile(join(root, DOCKER_SANDBOX_CANARY_BINDING)))).toBe(build.metadata.bindingSha256);
  });

  test.each([undefined, null])("materializes and dry-loads the compiler's implicit default export (%s)", async (exportName) => {
    const root = await fixture();
    const path = `${COMPILE}/compiled-agent-manifest.json`;
    const manifest = JSON.parse(await readFile(join(root, path), "utf8"));
    manifest.sandbox.exportName = exportName;
    await put(root, path, manifest);
    const result = await helper(root, { version: 1, stage: "materialize", selection: SELECTION });
    expect(result.stderr).toBe("");
    expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({ ok: true, stage: "materialize" });
    const build = await readDockerSandboxCanaryBuild(root, SELECTION);
    expect(build.metadata.exportName).toBe("default");
    const loaded = await helper(root, { version: 1, stage: "dry-load", build });
    expect(loaded.stderr).toBe("");
    expect(parseDockerSandboxCanaryVerdict(loaded.stdout, loaded.exitCode)).toMatchObject({ ok: true, stage: "complete" });
  });

  test("puts the versioned helper in the isolated build before production dependencies and output capture", async () => {
    const step = await dockerSandboxCanaryBuildStep(SELECTION);
    expect(step).toContain(`cat > ${DOCKER_SANDBOX_CANARY_HELPER}`);
    expect(step).toContain('"stage":"materialize"');
    expect(step).toContain("bundleAuthoredModuleCode");
    expect(step).not.toContain("docker exec");
  });

  test.each(["dry-load", "probe"] as const)("refuses %s in Eve development mode before runtime preparation", async (stage) => {
    const { root, build } = await materialized();
    const input: DockerSandboxCanaryInput = stage === "dry-load" ? { version: 1, stage, build }
      : { version: 1, stage, build, sessions: sessions(), nonce: randomBytes(32).toString("hex"), witnesses: witnesses() };
    const result = await helper(root, input, { EVE_DEV: "1" });
    expect(result.stderr).toBe("");
    expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toEqual({
      version: 1, ok: false, stage: "load", code: "EVE_DOCKER_SANDBOX_PROBE", cleanup: "not-opened",
    });
  });

  test.each([DOCKER_SANDBOX_CANARY_BINDING, DOCKER_SANDBOX_CANARY_METADATA,
    `${COMPILE}/compiled-agent-manifest.json`, `${COMPILE}/sandbox-prepared-artifacts.json`, "agent/compiler-selected.ts",
    `.eve/sandbox-cache/eden-docker/templates/${KEY}/descriptor.json`])("refuses changed %s without echoing bytes", async (path) => {
    const { root, build } = await materialized();
    await writeFile(join(root, path), "fixture-secret-changed");
    const result = await helper(root, { version: 1, stage: "dry-load", build });
    expect(result.stderr).toBe("");
    expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({ ok: false, stage: "load", code: "EVE_DOCKER_SANDBOX_PROBE" });
    expect(result.stdout).not.toContain("fixture-secret");
  });

  test("refuses a changed but executable helper without echoing its bytes", async () => {
    const { root, build } = await materialized();
    const path = join(root, DOCKER_SANDBOX_CANARY_HELPER);
    await writeFile(path, `${await readFile(path, "utf8")}\nvoid "fixture-secret-changed";\n`);
    const result = await helper(root, { version: 1, stage: "dry-load", build });
    expect(result.stderr).toBe("");
    expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({ ok: false, stage: "load", code: "EVE_DOCKER_SANDBOX_PROBE" });
    expect(result.stdout).not.toContain("fixture-secret");
  });

  test("joins the captured binding proof into A's build inventory", async () => {
    const { root, build } = await materialized();
    const sandbox = await verifyDockerSandboxBuild(root, SELECTION, (path) => readFile(join(root, path)), () => false);
    expect(sandbox.canary).toEqual(build);
  });

  test("calls the captured selector and finally ends both IDs even when the first open is refused", async () => {
    const { root, build } = await materialized();
    const ids = sessions();
    const calls: Array<{ operation: string; body: any }> = [];
    const url = await broker((request, response, body) => {
      const operation = request.url!.slice(4);
      calls.push({ operation, body });
      if (operation === "start") json(response, 422, wire("IO"));
      else if (operation === "end") json(response, 200, {});
      else json(response, 400, wire("POLICY"));
    });
    const token = randomBytes(32).toString("hex");
    const result = await helper(root, { version: 1, stage: "probe", build, sessions: ids, nonce: randomBytes(32).toString("hex"), witnesses: witnesses() }, {
      EDEN_SANDBOX_BROKER_URL: url, EDEN_SANDBOX_BROKER_TOKEN: token,
    });
    expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({ ok: false, stage: "open", code: "EVE_DOCKER_SANDBOX_PROBE", cleanup: "ended" });
    expect(calls.map(({ operation }) => operation)).toEqual(["start", "end", "end"]);
    expect(calls.filter(({ operation }) => operation === "end").map(({ body }) => body)).toEqual(ids.map((session) => ({ session, state: null })));
    expect(result.stderr).toBe("");
    for (const secret of [...ids, token, "fixture-secret"]) expect(result.stdout).not.toContain(secret);
  });

  test("does not treat an ambiguous end as a passing cleanup", async () => {
    const { root, build } = await materialized();
    const ended: string[] = [];
    const url = await broker((request, response, body) => {
      if (request.url === "/v1/end") { ended.push(body.session); json(response, 503, wire("INDETERMINATE")); }
      else json(response, 422, wire("IO"));
    });
    const ids = sessions();
    const result = await helper(root, { version: 1, stage: "probe", build, sessions: ids, nonce: randomBytes(32).toString("hex"), witnesses: witnesses() }, {
      EDEN_SANDBOX_BROKER_URL: url, EDEN_SANDBOX_BROKER_TOKEN: randomBytes(32).toString("hex"),
    });
    expect(ended).toEqual(ids);
    expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({ ok: false, stage: "cleanup", code: "CLEANUP_UNVERIFIED", cleanup: "unverified" });
    expect(result.stderr).toBe("");
  });

  test.each(["ownership", "third-identity", "bytes", "command", "missing-positive"])(
    "refuses %s through the real Eve/provider path against a scripted broker", async (mode) => {
      const { root, build } = await materialized();
      const ids = sessions();
      const handles = ["1".repeat(32), "2".repeat(32)];
      const files = ids.map(() => new Map([["/workspace/seed.txt", Buffer.from("prepared seed\n")]]));
      let active = 0;
      const ended: string[] = [];
      const resumed: string[] = [];
      const starts: unknown[] = [];
      const url = await broker((request, response, body) => {
        const index = ids.indexOf(body.session);
        const operation = request.url!.slice(4);
        if (operation === "start") {
          starts.push(body.template);
          json(response, 200, { state: { version: 1, handle: handles[index] } });
        } else if (operation === "readFile") {
          const content = mode === "bytes" && index === 1 && body.path.endsWith("-proof")
            ? files[0]!.get(body.path) : files[index]!.get(body.path);
          json(response, 200, { data: content?.toString("base64") ?? null });
        } else if (operation === "writeFiles") {
          for (const file of body.files) files[index]!.set(file.path, Buffer.from(file.data, "base64"));
          json(response, 200, {});
        } else if (operation === "spawn") {
          active++;
          const data = body.command.startsWith("cat ") ? files[index]!.get(body.command.slice(4))! : Buffer.from("canary-b");
          response.writeHead(200, { "content-type": "application/x-ndjson" });
          response.write(`${JSON.stringify({ type: "started", process: "3".repeat(32) })}\n`);
          response.write(`${JSON.stringify({ type: "stdout", data: data.toString("base64") })}\n`);
          setTimeout(() => {
            active--;
            response.end(`${JSON.stringify({ type: "exit", exitCode: mode === "command" ? 7 : 0 })}\n`);
          }, 30);
        } else if (operation === "resume") {
          resumed.push(body.session);
          const accepted = mode === "ownership" || (mode === "third-identity" && index === -1);
          if (accepted) json(response, 200, { state: body.state });
          else json(response, index === -1 ? 503 : 409, wire(index === -1 ? "FENCED" : "OWNERSHIP"));
        } else if (operation === "end") {
          expect(active).toBe(0);
          ended.push(body.session);
          json(response, 200, {});
        } else json(response, 400, wire("POLICY"));
      });
      const witness = createTcpServer((socket) => {
        socket.on("error", () => undefined);
        socket.once("data", () => socket.end("wrong-positive-control"));
      });
      witness.listen(0, "127.0.0.1");
      await once(witness, "listening");
      cleanup.push(() => new Promise<void>((resolve) => witness.close(() => resolve())));
      const inputWitnesses = [
        { ...witnesses()[3], address: "127.0.0.1", port: (witness.address() as { port: number }).port },
        ...witnesses().slice(0, 3),
      ];
      const result = await helper(root, { version: 1, stage: "probe", build, sessions: ids, nonce: randomBytes(32).toString("hex"), witnesses: inputWitnesses }, {
        EDEN_SANDBOX_BROKER_URL: url, EDEN_SANDBOX_BROKER_TOKEN: randomBytes(32).toString("hex"),
      });
      expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({
        ok: false, code: mode === "command" ? "EVE_DOCKER_SANDBOX_PROBE" : "EVE_DOCKER_SANDBOX_ISOLATION", cleanup: "ended",
        stage: mode === "missing-positive" ? "raw-network" : mode === "command" || mode === "bytes" ? "files" : "ownership",
      });
      expect(ended).toEqual(ids);
      const artifact = JSON.parse(await readFile(join(root, `${COMPILE}/sandbox-prepared-artifacts.json`), "utf8")).entries[0].artifact;
      expect(starts).toEqual([artifact, artifact]);
      if (mode === "third-identity" || mode === "missing-positive") {
        expect(resumed[0]).toBe(ids[1]);
        expect(resumed).toHaveLength(2);
        expect(ids).not.toContain(resumed[1]);
      }
      expect(result.stderr).toBe("");
      for (const id of [...ids, ...handles]) expect(result.stdout).not.toContain(id);
    },
  );

  test("uses a fresh marker outside prepared seed files and directories without exposing its nonce", async () => {
    const seedPaths = [
      ".eden-sandbox-canary-proof",
      `.eden-sandbox-canary-${"01".repeat(16)}-0-proof`,
      `.eden-sandbox-canary-${"01".repeat(16)}-1-proof/nested.txt`,
    ];
    const { root, build } = await materialized(SOURCE, seedPaths);
    const preload = join(root, "marker-entropy.mjs");
    await writeFile(preload, `import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
const original = crypto.randomBytes;
crypto.randomBytes = (size, ...args) => size === 16 ? Buffer.alloc(size, 1) : original(size, ...args);
syncBuiltinESMExports();
`);
    const ids = sessions();
    const nonce = randomBytes(32).toString("hex");
    const handles = ["1".repeat(32), "2".repeat(32)];
    const seedContent = Buffer.from("prepared seed\n");
    const files = ids.map(() => new Map(seedPaths.map((path) => [`/workspace/${path}`, seedContent])));
    const markers: string[] = [];
    const commands: string[] = [];
    const absentReads: string[] = [];
    const ended: string[] = [];
    const url = await broker((request, response, body) => {
      const index = ids.indexOf(body.session);
      const operation = request.url!.slice(4);
      if (operation === "start") json(response, 200, { state: { version: 1, handle: handles[index] } });
      else if (operation === "readFile") {
        const bytes = files[index]!.get(body.path);
        if (index === 1 && bytes === undefined) absentReads.push(body.path);
        json(response, 200, { data: bytes?.toString("base64") ?? null });
      } else if (operation === "writeFiles") {
        for (const file of body.files) {
          const overlaps = [...files[index]!.keys()].some((path) =>
            path === file.path || path.startsWith(`${file.path}/`) || file.path.startsWith(`${path}/`));
          if (overlaps) { json(response, 422, wire("IO")); return; }
          markers.push(file.path);
          files[index]!.set(file.path, Buffer.from(file.data, "base64"));
        }
        json(response, 200, {});
      } else if (operation === "spawn") {
        commands.push(body.command);
        const data = body.command.startsWith("cat ") ? files[index]!.get(body.command.slice(4))! : Buffer.from("canary-b");
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end([
          { type: "started", process: "3".repeat(32) }, { type: "stdout", data: data.toString("base64") }, { type: "exit", exitCode: 0 },
        ].map((event) => JSON.stringify(event)).join("\n") + "\n");
      } else if (operation === "resume") json(response, index === -1 ? 503 : 409, wire(index === -1 ? "FENCED" : "OWNERSHIP"));
      else if (operation === "end") { ended.push(body.session); json(response, 200, {}); }
      else json(response, 400, wire("POLICY"));
    });
    const witness = createTcpServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => socket.end("wrong-positive-control"));
    });
    witness.listen(0, "127.0.0.1");
    await once(witness, "listening");
    cleanup.push(() => new Promise<void>((resolve) => witness.close(() => resolve())));
    const result = await helper(root, {
      version: 1, stage: "probe", build, sessions: ids, nonce,
      witnesses: [
        { ...witnesses()[3], address: "127.0.0.1", port: (witness.address() as { port: number }).port },
        ...witnesses().slice(0, 3),
      ],
    }, {
      NODE_OPTIONS: `--import=${preload}`, EDEN_SANDBOX_BROKER_URL: url, EDEN_SANDBOX_BROKER_TOKEN: randomBytes(32).toString("hex"),
    });
    expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({
      ok: false, stage: "raw-network", code: "EVE_DOCKER_SANDBOX_ISOLATION", cleanup: "ended",
    });
    expect(markers).toHaveLength(1);
    const marker = markers[0]!;
    for (const path of seedPaths.map((path) => `/workspace/${path}`)) {
      expect(marker === path || marker.startsWith(`${path}/`) || path.startsWith(`${marker}/`)).toBe(false);
      for (const session of files) expect(session.get(path)).toEqual(seedContent);
    }
    expect(files[0]!.get(marker)).toEqual(Buffer.from(nonce));
    expect(absentReads).toEqual([marker, marker]);
    expect(commands).toEqual([`cat ${marker}`, "printf '%s' canary-b"]);
    expect(ended).toEqual(ids);
    expect(result.stderr).toBe("");
    for (const secret of [nonce, ...ids, ...handles]) {
      expect(result.stdout).not.toContain(secret);
      expect(commands.join("\n")).not.toContain(secret);
    }
  });

  test.each(["not-json fixture-secret", JSON.stringify({ version: 2, stage: "probe", secret: "fixture-secret" }), "x".repeat(17000)])(
    "emits one fixed verdict for invalid or oversized input", async (input) => {
      const root = await fixture();
      const result = await helper(root, input);
      expect(result.stderr).toBe("");
      expect(parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode)).toMatchObject({ ok: false, stage: "input", code: "EVE_DOCKER_SANDBOX_PROBE", cleanup: "not-opened" });
      expect(result.stdout).not.toContain("fixture-secret");
    },
  );

  test("keeps identities and witnesses in stdin and requires a full serving-container ID", async () => {
    const { build } = await materialized();
    const input: DockerSandboxCanaryInput = { version: 1, stage: "probe", build, sessions: sessions(), nonce: randomBytes(32).toString("hex"), witnesses: witnesses() };
    const request = dockerSandboxCanaryExec(input);
    expect(request.command).toEqual(["node", `/workspace/${DOCKER_SANDBOX_CANARY_HELPER}`]);
    expect(JSON.parse(request.stdin)).toEqual(input);
    expect(request.timeoutMs).toBe(600_000);
    const exec = async () => ({ stdout: '{"version":1,"ok":true,"stage":"complete","code":"EVE_DOCKER_SANDBOX_CANARY_READY","cleanup":"ended"}\n', exitCode: 0 });
    await expect(runDockerSandboxCanary(exec, "short-id", input)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_PROBE" });
    await expect(runDockerSandboxCanary(exec, "c".repeat(64), input)).resolves.toMatchObject({ ok: true, cleanup: "ended" });
    const notOpened = async () => ({ stdout: '{"version":1,"ok":true,"stage":"complete","code":"EVE_DOCKER_SANDBOX_CANARY_READY","cleanup":"not-opened"}\n', exitCode: 0 });
    await expect(runDockerSandboxCanary(notOpened, "c".repeat(64), input)).rejects.toMatchObject({ code: "EVE_DOCKER_SANDBOX_PROBE" });
    expect(() => parseDockerSandboxCanaryVerdict('{"secret":"fixture-secret"}', 0)).toThrow();
  });
});

describe("gateway nonce witness", () => {
  const script = fileURLToPath(new URL("../sandbox-docker/gateway.mjs", import.meta.url));

  test.each(["0.0.0.0", "::", "0:0:0:0:0:0:0:0", "localhost", "127.0.0.1%zone"])("silently refuses invalid or wildcard binding %s", async (address) => {
    const child = spawn(process.execPath, [script], { env: { EDEN_SANDBOX_WITNESS_ADDRESS: address, EDEN_SANDBOX_WITNESS_NONCE: "a".repeat(64) } });
    let output = "";
    child.stdout.on("data", (bytes) => output += bytes);
    child.stderr.on("data", (bytes) => output += bytes);
    const [code] = await once(child, "close");
    expect(code).toBe(1);
    expect(output).toBe("");
  });

  test("binds the exact address and port, answers the fixed protocol, and refuses a collision without logging", async () => {
    const nonce = randomBytes(32).toString("hex");
    const env = { EDEN_SANDBOX_WITNESS_ADDRESS: "127.0.0.1", EDEN_SANDBOX_WITNESS_NONCE: nonce };
    const child = spawn(process.execPath, [script], { env });
    const closed = once(child, "close");
    cleanup.push(async () => { child.kill(); await closed; });
    let output = "";
    child.stdout.on("data", (bytes) => output += bytes);
    child.stderr.on("data", (bytes) => output += bytes);
    const exchange = (text: string) => new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: 37817 });
      let value = "";
      socket.setTimeout(1000, () => socket.destroy(new Error("witness timeout")));
      socket.once("connect", () => socket.write(text));
      socket.on("data", (chunk) => value += chunk);
      socket.once("end", () => resolve(value));
      socket.once("error", reject);
    });
    let response;
    for (let attempt = 0; attempt < 20; attempt++) {
      try { response = await exchange("EDEN_SANDBOX_CANARY\n"); break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
    }
    expect(response).toBe(nonce);
    expect(await exchange("wrong request\n")).toBe("");
    const collision = spawn(process.execPath, [script], { env });
    let collisionOutput = "";
    collision.stdout.on("data", (bytes) => collisionOutput += bytes);
    collision.stderr.on("data", (bytes) => collisionOutput += bytes);
    const [code] = await once(collision, "close");
    expect(code).toBe(1);
    expect(collisionOutput).toBe("");
    expect(output).toBe("");
  });
});

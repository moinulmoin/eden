import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statfsSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { DEFAULT_EVE_HOST_REQUIREMENTS, DEFAULT_EVE_NODE_IMAGE } from "../src/eve-candidate.js";
import { withEveDockerPostgresProbe } from "../src/eve-docker-postgres.js";
import { buildEveProjectSnapshot, createDockerEveProjectBuilder, eveDockerProxyOptOut } from "../src/eve-packaging.js";
import { buildEveRuntimeImage, discardEveRuntimeImage } from "../src/eve-runtime-image.js";

const exec = promisify(execFile);
const idPattern = /^[a-f0-9]{64}$/u;
const key = 0x4544454e00000001n;
const lockPidSql = "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted " +
  `AND classid = ${key >> 32n} AND objid = ${key & 0xffffffffn} AND objsubid = 1`;
const busy = "EDEN_AWS_FENCE_BUSY";
const lost = "EDEN_AWS_FENCE_LOST";
const startupTree = `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const linger = process.env.FENCE_TEST_LINGER === "yes";
const worker = process.argv[2] === "worker";
const leaf = process.argv[2] === "leaf";
if (!worker && !leaf && process.argv.slice(2).join(" ") !== "start --host 0.0.0.0 --port 8080") process.exit(1);
writeSync(1, (worker ? "WORKER " : leaf ? "LEAF " : "EVE_STARTED ") + process.pid + "\\n");
const child = leaf ? undefined : spawn(process.execPath, [__filename, worker ? "leaf" : "worker"], {stdio: "inherit"});
process.on("SIGTERM", () => {
  if (!linger) return;
  child?.kill("SIGTERM");
  if (leaf) return void setTimeout(() => process.exit(0), 2000);
  if (!worker) writeSync(1, "EVE_TERM\\n");
  process.exit(worker ? 0 : 42);
});
setInterval(() => {}, 1000);
`;
const ps = `
const fs = require("node:fs");
for (const pid of process.argv.slice(1)) {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    if (!["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3))) {
      console.log(pid + " " + fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").replaceAll("\\0", " "));
    }
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  }
}
`;

async function until<T>(read: () => Promise<T | undefined>, ms: number, message: string): Promise<T> {
  const deadline = performance.now() + ms;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error(message);
}

describe.skipIf(process.env.EDEN_TEST_AWS_FENCE !== "1")("AWS entry with Postgres 16 and Linux processes", () => {
  const nonce = randomBytes(16).toString("hex");
  const label = "dev.eden.test-run";
  const password = randomBytes(24).toString("hex");
  const dbHost = "eden-fence-db";
  const alternateHost = "eden-fence-wrong-name";
  const url = `postgres://postgres:${password}@${dbHost}:5432/postgres?sslmode=verify-full&sslrootcert=/eden-db.crt`;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  const containers = new Set<string>();
  let root = "";
  let socket = "";
  let network = "";
  let db = "";
  let image = "";
  let entrySource = "";
  let imageBefore = "";
  let serial = 0;
  let discardRuntime: (() => Promise<boolean>) | undefined;

  function noSecret(text: string): void {
    if (text.includes(password) || /postgres(?:ql)?:\/\//iu.test(text)) {
      throw new Error("A database connection detail escaped to test argv or output");
    }
  }

  async function docker(args: string[], values: NodeJS.ProcessEnv = {}, timeout = 120_000): Promise<string> {
    noSecret(args.join("\0"));
    const { stdout, stderr } = await exec("docker", ["--host", socket, ...args], {
      env: { ...env, ...values }, timeout,
    }).catch((error: { stdout?: string; stderr?: string }) => {
      noSecret((error.stdout ?? "") + (error.stderr ?? ""));
      throw new Error(`Docker ${args[0]} failed: ${(error.stderr ?? "").trim().slice(0, 500)}`);
    });
    noSecret(stdout + stderr);
    return (args[0] === "logs" ? stdout + stderr : stdout).trim();
  }

  async function create(args: string[], values?: NodeJS.ProcessEnv): Promise<string> {
    const id = await docker([
      "container", "create", "--name", `eden-aws-fence-${nonce}-${++serial}`, "--label", `${label}=${nonce}`,
      "--network", network, ...eveDockerProxyOptOut, ...args,
    ], values);
    expect(id).toMatch(idPattern);
    containers.add(id);
    await docker(["container", "start", id]);
    return id;
  }

  async function remove(id: string): Promise<void> {
    expect(await docker(["container", "inspect", "--format", `{{.Id}} {{index .Config.Labels "${label}"}}`, id]))
      .toBe(`${id} ${nonce}`);
    await docker(["container", "rm", "--force", "--volumes", id]);
    expect(await docker(["container", "ls", "-a", "--no-trunc", "--filter", `id=${id}`, "--format", "{{.ID}}"])).toBe("");
    containers.delete(id);
  }

  const adminArgs = () => ["exec", db, "psql", "-wqAt", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"];
  const sql = (query: string) => docker([...adminArgs(), "-c", query]);
  const logs = (id: string) => docker(["logs", id]);
  const stop = (id: string) => docker(["container", "kill", "--signal=TERM", id]);
  const snapshot = () => docker(["image", "inspect", "--format", "{{.Id}} {{json .RootFS.Layers}} {{json .Config.Entrypoint}}", image]);
  const argsFor = (mode: "serve" | "migrate") => ["--input-type=commonjs", "-e", entrySource, "--", mode];
  const mountsForTree = () => [
    "--mount", `type=bind,src=${join(root, "eve")},dst=/workspace/node_modules/.bin/eve,readonly`,
    "--mount", `type=bind,src=${join(root, "tree.cjs")},dst=/tree.cjs,readonly`,
  ];

  async function task(mode: "serve" | "migrate", options: { tree?: boolean; dbUrl?: string } = {}) {
    return create([
      "--platform=linux/amd64", "--env", "WORKFLOW_POSTGRES_URL", "--env", "WORKFLOW_LOCAL_BASE_URL=http://127.0.0.1:8080",
      "--mount", `type=bind,src=${join(root, "db.crt")},dst=/eden-db.crt,readonly`,
      ...(options.tree ? [...mountsForTree(), "--env", "FENCE_TEST_LINGER=yes"] : []),
      "--entrypoint", "node", image, ...argsFor(mode),
    ], { WORKFLOW_POSTGRES_URL: options.dbUrl ?? url });
  }

  async function exit(id: string, code: number, expectedLogs?: string): Promise<void> {
    expect(await docker(["container", "wait", id], {}, 80_000)).toBe(String(code));
    const actual = await logs(id);
    if (expectedLogs !== undefined) expect(actual).toBe(expectedLogs);
  }

  async function waitForLog(read: () => Promise<string>, line: RegExp, ms = 23_000): Promise<RegExpMatchArray> {
    return until(async () => (await read()).match(line) ?? undefined, ms, `Did not see ${line.source}`);
  }

  function attached(args: string[]) {
    noSecret(args.join("\0"));
    const child = spawn("docker", ["--host", socket, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let text = "";
    child.stdin.on("error", () => child.kill());
    child.stdout.on("data", (bytes) => { text += String(bytes); });
    child.stderr.on("data", (bytes) => { text += String(bytes); });
    return {
      child,
      output: () => { noSecret(text); return text.trim(); },
      status: new Promise<number>((done) => {
        child.once("error", () => done(-1));
        child.once("close", (code) => done(code ?? -1));
      }),
    };
  }

  beforeAll(async () => {
    if (process.platform === "darwin") {
      const disk = statfsSync("/System/Volumes/Data");
      if (disk.bavail * disk.bsize < 8 * 1024 ** 3) throw new Error("Need at least 8 GiB free to build test images");
    }
    root = realpathSync(mkdtempSync(join(tmpdir(), "eden-aws-fence-")));
    const ctxEnv = { ...env, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
    const context = async (...args: string[]) => (await exec("docker", ["context", ...args], { env: ctxEnv })).stdout.trim();
    const host = (!ctxEnv.DOCKER_CONTEXT && process.env.DOCKER_HOST) || await context(
      "inspect", "--format", '{{(index .Endpoints "docker").Host}}', await context("show"),
    );
    if (!host.startsWith("unix:///")) throw new Error("The fence test requires a local Docker Unix socket");
    const localPath = realpathSync(host.slice(7));
    expect(lstatSync(localPath).isSocket()).toBe(true);
    socket = `unix://${localPath}`;
    const engineId = await docker(["info", "--format", "{{.ID}}"]);
    const dbImage = await docker(["image", "inspect", "--format", "{{.Id}}", "postgres:16"]);
    expect(dbImage).toMatch(/^sha256:[a-f0-9]{64}$/u);
    const assertPinned = async () => { expect(await docker(["info", "--format", "{{.ID}}"])).toBe(engineId); };
    const writer = { writeEvidence: async (name: string, contents: string) =>
      writeFileSync(join(root, name), contents, { flag: "wx", mode: 0o600 }) };
    const project = join(root, "project");
    cpSync(join(import.meta.dirname, "../../../validation/eve-compat/latest"), project, {
      recursive: true, filter: (path) => !["node_modules", ".output", ".eve", ".eden"].includes(basename(path)),
    });
    const nodeImage = DEFAULT_EVE_NODE_IMAGE;
    const builder = createDockerEveProjectBuilder({ nodeImage, scope: { socket, engineId, assertPinned, writer } });
    if (builder.discard === undefined) throw new Error("The stock builder cannot discard its fixture image");
    const built = await buildEveProjectSnapshot({
      projectRoot: project, artifactRoot: join(project, ".eden/eve-deploy/generations", `aws-fence-${nonce}`), builder, nodeImage,
    });
    if (built.candidateImageId !== null && built.image?.imageReference != null) {
      await builder.discard({ imageId: built.candidateImageId, imageReference: built.image.imageReference });
    }
    if (!built.deployable || built.candidate === null) {
      throw new Error(`Could not package the frozen Eve fixture: ${built.returnCode} ${built.error?.reason ?? ""}`);
    }
    const candidate = built.candidate;
    const evidence = { engineId, writer, nonce };
    await withEveDockerPostgresProbe(socket, project, evidence, async ({ network: bootNetwork, postgresUrl }) => {
      const runtime = await buildEveRuntimeImage({
        candidate, nodeImage, hostRequirements: DEFAULT_EVE_HOST_REQUIREMENTS,
        dockerHost: socket, assertPinned, bootNetwork, bootPostgresUrl: postgresUrl, bootProbeEvidence: evidence,
        healthTimeoutMs: 90_000, workflowWorld: "@workflow/world-postgres",
      });
      if (runtime.image === null) throw new Error(`Could not boot the stock Eve image: ${runtime.returnCode} ${runtime.error?.reason ?? ""}`);
      image = runtime.image.imageId;
      discardRuntime = () => discardEveRuntimeImage({
        imageId: image, generationId: candidate.generationId, generationRoot: candidate.generationRoot,
        dockerHost: socket, assertPinned,
      });
    });
    const { EVE_AWS_ENTRY_SOURCE } = await import("../dist/eve-aws-entry.js");
    entrySource = EVE_AWS_ENTRY_SOURCE;
    imageBefore = await snapshot();
    expect(JSON.parse(imageBefore.slice(imageBefore.lastIndexOf(" [") + 1))).toEqual(
      ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"],
    );

    const tls = join(root, "tls");
    mkdirSync(tls, { mode: 0o700 });
    await exec("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${dbHost}`,
      "-addext", `subjectAltName=DNS:${dbHost}`, "-keyout", join(tls, "db.key"), "-out", join(tls, "db.crt"),
    ], { env });
    cpSync(join(tls, "db.crt"), join(root, "db.crt"));
    writeFileSync(join(root, "eve"), '#!/bin/sh\nexec node /tree.cjs "$@"\n', { mode: 0o755 });
    writeFileSync(join(root, "tree.cjs"), startupTree);
    network = await docker(["network", "create", "--internal", "--label", `${label}=${nonce}`, `eden-aws-fence-${nonce}`]);
    expect(network).toMatch(idPattern);
    db = await create([
      "--network-alias", dbHost, "--network-alias", alternateHost, "--env", "POSTGRES_PASSWORD",
      "--mount", "type=tmpfs,target=/var/lib/postgresql/data", "--mount", `type=bind,src=${tls},dst=/cert,readonly`,
      "--entrypoint", "sh", dbImage, "-ceu",
      "install -o postgres -g postgres -m 600 /cert/db.key /tmp/db.key; cp /cert/db.crt /tmp/db.crt; " +
      "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_key_file=/tmp/db.key -c ssl_cert_file=/tmp/db.crt",
    ], { POSTGRES_PASSWORD: password });
    await until(() => docker(["exec", db, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).catch(() => undefined),
      30_000, "Postgres 16 did not accept TCP connections");
    expect(await sql("SHOW server_version_num")).toMatch(/^16\d{4}$/u);
  }, 30 * 60_000);

  afterEach(async () => { for (const id of containers) if (id !== db) await remove(id); });
  afterAll(async () => {
    try {
      const clean = await Promise.allSettled([...containers].map(remove));
      for (const attempt of clean) if (attempt.status === "rejected") throw attempt.reason;
      if (network) {
        expect(await docker(["network", "inspect", "--format", `{{.Id}} {{index .Labels "${label}"}}`, network]))
          .toBe(`${network} ${nonce}`);
        await docker(["network", "rm", network]);
        expect(await docker(["network", "ls", "--no-trunc", "--filter", `id=${network}`, "--format", "{{.ID}}"])).toBe("");
      }
      if (imageBefore) expect(await snapshot()).toBe(imageBefore);
    } finally {
      try {
        if (discardRuntime !== undefined) expect(await discardRuntime()).toBe(true);
      } finally {
        if (root) rmSync(root, { recursive: true, force: true });
      }
    }
  }, 120_000);

  test("uses verified TLS, runs the real World setup quietly, and stops real Eve on TERM", async () => {
    const wrongName = await task("serve", { tree: true, dbUrl: url.replace(dbHost, alternateHost) });
    await exit(wrongName, 75, busy);
    const downgrade = await task("serve", { tree: true, dbUrl: url.replace("verify-full", "no-verify") });
    await exit(downgrade, 75, busy);
    const migration = await task("migrate");
    await exit(migration, 0, "");
    expect(await sql("SELECT to_regclass('workflow_drizzle.workflow_migrations') IS NOT NULL")).toBe("t");
    const service = await task("serve");
    await until(async () => {
      const ready = await docker([
        "exec", service, "node", "-e",
        "fetch('http://127.0.0.1:8080/eve/v1/health',{signal:AbortSignal.timeout(1000)}).then(async r=>{const b=await r.json();if(r.ok&&b.status==='ready'&&b.workflowId)console.log('ready')}).catch(()=>{})",
      ]).catch(() => undefined);
      return ready === "ready" ? true : undefined;
    }, 70_000, "The unmodified Eve supervisor did not serve its health route");
    expect(await sql(lockPidSql)).toMatch(/^\d+$/u);
    await stop(service);
    await exit(service, 0);
    await until(async () => (await sql(lockPidSql)) === "" ? true : undefined, 3000, "Eve did not release its fence on stop");
  }, 130_000);

  test("refuses migration while Eve holds the lock, and waits the full grace before takeover", async () => {
    const first = await task("serve", { tree: true });
    await waitForLog(() => logs(first), /^LEAF \d+$/mu);
    const migration = await task("migrate");
    await exit(migration, 75, busy);
    const next = await task("serve", { tree: true });
    await delay(500);
    expect(await logs(next)).toBe("");
    await docker(["container", "kill", "--signal=KILL", first]);
    const killed = Date.parse(await docker(["container", "inspect", "--format", "{{.State.FinishedAt}}", first]));
    const started = await waitForLog(() => docker(["logs", "--timestamps", next]), /^(\S+) EVE_STARTED \d+$/mu);
    const elapsed = Date.parse(started[1]!) - killed;
    console.info(`Fence takeover: ${elapsed} ms after first task was killed`);
    expect(elapsed).toBeGreaterThanOrEqual(15_000);
    expect(elapsed).toBeLessThan(18_000);
    await waitForLog(() => logs(next), /^LEAF \d+$/mu);
    await stop(next);
    await waitForLog(() => logs(next), /^EVE_TERM$/mu, 1500);
    expect(await sql(lockPidSql)).toMatch(/^\d+$/u);
    await exit(next, 42);
  }, 125_000);

  test("refuses Eve while the real migration is blocked in Postgres", async () => {
    const blocker = attached(["exec", "-i", ...adminArgs().slice(1)]);
    try {
      blocker.child.stdin.write("BEGIN; LOCK TABLE workflow_drizzle.workflow_migrations IN ACCESS EXCLUSIVE MODE; SELECT 'BLOCKED';\n");
      await waitForLog(async () => blocker.output(), /^BLOCKED$/mu, 5000);
      const migration = await task("migrate");
      await until(async () => (await sql(
        "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%workflow_migrations%'",
      )) === "1" ? true : undefined, 25_000, "The setup script did not run under the wrapper");
      const service = await task("serve", { tree: true });
      await exit(service, 75, busy);
      expect(await sql(lockPidSql)).toMatch(/^\d+$/u);
      blocker.child.stdin.end("ROLLBACK;\n\\q\n");
      await exit(migration, 0, "");
    } finally {
      if (!blocker.child.stdin.destroyed && !blocker.child.stdin.writableEnded) blocker.child.stdin.end("ROLLBACK;\n\\q\n");
      expect(await blocker.status).toBe(0);
    }
  }, 125_000);

  test.each(["backend termination", "network loss"] as const)("SIGKILLs every group member on %s", async (fault) => {
    const anchor = await create([
      "--platform=linux/amd64", "--env", "WORKFLOW_POSTGRES_URL", ...mountsForTree(),
      "--mount", `type=bind,src=${join(root, "db.crt")},dst=/eden-db.crt,readonly`,
      "--entrypoint", "node", image, "-e", "setInterval(() => {}, 1000)",
    ], { WORKFLOW_POSTGRES_URL: url });
    const running = attached(["exec", anchor, "node", ...argsFor("serve")]);
    const read = async () => running.output();
    await waitForLog(read, /^LEAF \d+$/mu);
    const pids = Array.from(running.output().matchAll(/^(?:EVE_STARTED|WORKER|LEAF) (\d+)$/gmu), (match) => match[1]!);
    expect(pids).toHaveLength(3);
    const members = () => docker(["exec", anchor, "node", "-e", ps, "--", ...pids]);
    const original = await members();
    expect(original.split("\n")).toHaveLength(3);
    const started = performance.now();
    try {
      if (fault === "network loss") {
        await docker(["pause", db]);
      } else {
        const pid = await sql(lockPidSql);
        expect(pid).toMatch(/^\d+$/u);
        expect(await sql(`SELECT pg_terminate_backend(${pid})`)).toBe("t");
      }
      const status = await until(async () => Promise.race([running.status, delay(50, undefined)]),
        7800, "The process group did not stop in the heartbeat bound");
      const elapsed = Math.round(performance.now() - started);
      console.info(`Fence ${fault}: ${elapsed} ms to exit`);
      expect(status).toBe(76);
      expect(running.output().split("\n").at(-1)).toBe(lost);
      expect(await members()).toBe("");
    } finally {
      if (fault === "network loss") await docker(["unpause", db]);
    }
  }, 45_000);
});

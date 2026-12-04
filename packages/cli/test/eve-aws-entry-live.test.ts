import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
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
const config = "EDEN_AWS_FENCE_CONFIG";
const connect = "EDEN_AWS_FENCE_CONNECT";
const lost = "EDEN_AWS_FENCE_LOST";
const pooled = "EDEN_AWS_FENCE_POOLED";
const pgbouncer = "edoburu/pgbouncer@sha256:7d7a27d9e90985cab5cf42256f5c13a3120baa4b055b69df37beb272b89b2340";
const runtimeNode = "/usr/local/bin/node";
const startupTree = `
const { spawn } = require("node:child_process");
const { readFileSync, writeSync } = require("node:fs");
const linger = process.env.FENCE_TEST_LINGER === "yes";
const worker = process.argv[2] === "worker";
const leaf = process.argv[2] === "leaf";
if (!worker && !leaf && process.argv.slice(2).join(" ") !== "start --host 0.0.0.0 --port 8080") process.exit(1);
const uptime = worker || leaf ? "" : " " + readFileSync("/proc/uptime", "utf8").split(" ")[0];
writeSync(1, (worker ? "WORKER " : leaf ? "LEAF " : "EVE_STARTED ") + process.pid + uptime + "\\n");
const child = leaf ? undefined : spawn(process.execPath, [__filename, worker ? "leaf" : "worker"], {stdio: "inherit"});
process.on("SIGTERM", () => {
  if (!linger) return;
  child?.kill("SIGTERM");
  if (leaf) return void setTimeout(() => process.exit(0), 4000);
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
  const networkName = `eden-aws-fence-${nonce}`;
  const password = randomBytes(24).toString("hex");
  const dbHost = "eden-fence-db";
  const poolHost = "eden-fence-pool";
  const alternateHost = "eden-fence-wrong-name";
  const url = `postgres://postgres:${password}@${dbHost}:5432/postgres?sslmode=verify-full&sslrootcert=/eden-db.crt`;
  const poolUrl = url.replace(dbHost, poolHost);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  const containers = new Map<string, { imageId: string; id?: string }>();
  let root = "";
  let socket = "";
  let network = "";
  let networkPlanned = false;
  let db = "";
  let image = "";
  let poolImage = "";
  let entrySource = "";
  let evePackagePath = "";
  let eveCliPath = "";
  let worldPackagePath = "";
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

  function find(kind: "container" | "network", filter: string): Promise<string> {
    return docker([kind, "ls", ...(kind === "container" ? ["-a"] : []), "--no-trunc",
      "--filter", filter, "--format", "{{.ID}}"]);
  }

  function findNamed(kind: "container" | "network", name: string): Promise<string> {
    return find(kind, `name=^${kind === "container" ? "/" : ""}${name}$`);
  }

  async function create(imageId: string, options: string[], command: string[], values?: NodeJS.ProcessEnv): Promise<string> {
    const name = `${networkName}-${++serial}`;
    const planned: { imageId: string; id?: string } = { imageId };
    expect(await findNamed("container", name)).toBe("");
    containers.set(name, planned);
    const id = await docker([
      "container", "create", "--name", name, "--label", `${label}=${nonce}`,
      "--network", network, ...eveDockerProxyOptOut, ...options, imageId, ...command,
    ], values);
    expect(id).toMatch(idPattern);
    planned.id = id;
    await proveContainer(name, imageId, id);
    await docker(["container", "start", id]);
    return id;
  }

  async function proveContainer(name: string, imageId: string, id: string): Promise<void> {
    expect(await docker(["container", "inspect", "--format", `{{.Id}} {{.Name}} {{.Image}} {{index .Config.Labels "${label}"}}`, id]))
      .toBe(`${id} /${name} ${imageId} ${nonce}`);
  }

  async function remove(name: string, planned: { imageId: string; id?: string }): Promise<void> {
    const id = planned.id ?? await findNamed("container", name);
    if (id) expect(id).toMatch(idPattern);
    if (id && await find("container", `id=${id}`)) {
      await proveContainer(name, planned.imageId, id);
      await docker(["container", "rm", "--force", "--volumes", id]).catch(() => undefined);
      expect(await find("container", `id=${id}`)).toBe("");
    }
    expect(await findNamed("container", name)).toBe("");
    containers.delete(name);
  }

  async function removeNetwork(): Promise<void> {
    if (!networkPlanned) return;
    const id = network || await findNamed("network", networkName);
    if (id) expect(id).toMatch(idPattern);
    if (id && await find("network", `id=${id}`)) {
      expect(await docker(["network", "inspect", "--format", `{{.Id}} {{.Name}} {{index .Labels "${label}"}}`, id]))
        .toBe(`${id} ${networkName} ${nonce}`);
      await docker(["network", "rm", id]).catch(() => undefined);
      expect(await find("network", `id=${id}`)).toBe("");
    }
    expect(await findNamed("network", networkName)).toBe("");
  }

  const adminArgs = () => ["exec", db, "psql", "-wqAt", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"];
  const sql = (query: string) => docker([...adminArgs(), "-c", query]);
  const logs = (id: string) => docker(["logs", id]);
  const stop = (id: string) => docker(["container", "kill", "--signal=TERM", id]);
  const snapshot = () => docker(["image", "inspect", "--format", "{{.Id}} {{json .RootFS.Layers}} {{json .Config.Entrypoint}}", image]);
  const argsFor = (...args: string[]) => ["--input-type=commonjs", "-e", entrySource, "--", ...args];
  const mountsForTree = () => [
    "--mount", `type=bind,src=${join(root, "eve")},dst=${eveCliPath},readonly`,
    "--mount", `type=bind,src=${join(root, "tree.cjs")},dst=/tree.cjs,readonly`,
  ];

  async function task(mode: "serve" | "migrate" | undefined,
    options: { init?: boolean; tree?: boolean; dbUrl?: string | null; env?: string[]; without?: "eve" | "world" } = {}) {
    const masked = options.without === "eve" ? evePackagePath : worldPackagePath;
    return create(image, [
      ...(options.init === false ? [] : ["--init"]),
      "--platform=linux/amd64", "--env", "WORKFLOW_POSTGRES_URL", "--env", "WORKFLOW_LOCAL_BASE_URL=http://127.0.0.1:8080",
      ...(options.env ?? []).flatMap((assignment) => ["--env", assignment]),
      "--mount", `type=bind,src=${join(root, "db.crt")},dst=/eden-db.crt,readonly`,
      ...(options.without ? ["--mount", `type=bind,src=${join(root, "empty")},dst=${masked},readonly`] : []),
      ...(options.tree ? [...mountsForTree(), "--env", "FENCE_TEST_LINGER=yes"] : []),
      "--entrypoint", runtimeNode,
    ], argsFor(...(mode === undefined ? [] : [mode])), { WORKFLOW_POSTGRES_URL: options.dbUrl === null ? undefined : options.dbUrl ?? url });
  }

  async function exit(id: string, code: number, expectedLogs?: string, timeout = 80_000): Promise<string> {
    expect(await docker(["container", "wait", id], {}, timeout)).toBe(String(code));
    const actual = await logs(id);
    if (expectedLogs !== undefined) expect(actual).toBe(expectedLogs);
    return actual;
  }

  async function contend(mode: "serve" | "migrate", dbUrl = url): Promise<void> {
    const owner = await sql(lockPidSql);
    expect(owner).toMatch(/^\d+$/u);
    const started = performance.now();
    await exit(await task(mode, { tree: mode === "serve", dbUrl }), 75, busy);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(60_000);
    expect(elapsed).toBeLessThan(65_000);
    expect(await sql(lockPidSql)).toBe(owner);
  }

  async function startPool(mode: "transaction" | "session"): Promise<string> {
    const path = join(root, `pool-${mode}.ini`);
    writeFileSync(path, `[databases]
postgres = host=${dbHost} port=5432 dbname=postgres

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 5432
unix_socket_dir =
auth_type = scram-sha-256
auth_file = /tmp/users.txt
pool_mode = ${mode}
default_pool_size = ${mode === "transaction" ? 1 : 2}
client_tls_sslmode = require
client_tls_key_file = /tmp/db.key
client_tls_cert_file = /tmp/db.crt
server_tls_sslmode = verify-full
server_tls_ca_file = /tmp/db.crt
`);
    const pool = await create(poolImage, [
      "--network-alias", poolHost, "--user", "0:0", "--env", "POSTGRES_PASSWORD",
      "--mount", `type=bind,src=${path},dst=/pool.ini,readonly`,
      "--mount", `type=bind,src=${join(root, "tls")},dst=/cert,readonly`, "--entrypoint", "/bin/sh",
    ], ["-ceu",
      "install -o postgres -m 600 /cert/db.key /tmp/db.key; install -m 644 /cert/db.crt /tmp/db.crt; " +
      "install -m 644 /pool.ini /tmp/pool.ini; " +
      'umask 077; printf \'"postgres" "%s"\\n\' "$POSTGRES_PASSWORD" > /tmp/users.txt; chown postgres /tmp/users.txt; ' +
      "unset POSTGRES_PASSWORD; exec /usr/bin/pgbouncer -u postgres /tmp/pool.ini",
    ], { POSTGRES_PASSWORD: password });
    await until(() => docker(["exec", pool, "pg_isready", "-t", "1", "-h", "127.0.0.1", "-U", "postgres"])
      .catch(() => undefined), 10_000, "PgBouncer did not accept TCP connections");
    return pool;
  }

  async function observeLock() {
    const text = await docker([
      "exec", db, "sh", "-ceu",
      'read -r before _ </proc/uptime; printf "%s\\n" "$before"; "$@"; read -r after _ </proc/uptime; printf "%s\\n" "$after"',
      "observe-lock", ...adminArgs().slice(2), "-c", lockPidSql,
    ]);
    const lines = text.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.length).toBeLessThanOrEqual(3);
    return {
      before: Math.round(Number(lines[0]) * 1000),
      pid: lines.length === 3 ? lines[1] : "",
      after: Math.round(Number(lines.at(-1)) * 1000),
    };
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

  async function startTree(linger: boolean, dbUrl = url) {
    const anchor = await create(image, [
      "--init", "--platform=linux/amd64", "--env", "WORKFLOW_POSTGRES_URL", ...mountsForTree(),
      ...(linger ? ["--env", "FENCE_TEST_LINGER=yes"] : []),
      "--mount", `type=bind,src=${join(root, "db.crt")},dst=/eden-db.crt,readonly`,
      "--entrypoint", "node",
    ], ["-e", "setInterval(() => {}, 1000)"], { WORKFLOW_POSTGRES_URL: dbUrl });
    const running = attached([
      "exec", anchor, "sh", "-ceu", 'printf "WRAPPER %s\\n" "$$"; exec node "$@"', "fence", ...argsFor("serve"),
    ]);
    const read = async () => running.output();
    await waitForLog(read, /^LEAF \d+$/mu);
    const wrapper = running.output().match(/^WRAPPER (\d+)$/mu);
    const pids = Array.from(running.output().matchAll(/^(?:EVE_STARTED|WORKER|LEAF) (\d+)(?: [\d.]+)?$/gmu), (match) => match[1]!);
    expect(wrapper).not.toBeNull();
    expect(pids).toHaveLength(3);
    const members = () => docker(["exec", anchor, "node", "-e", ps, "--", ...pids]);
    expect((await members()).split("\n")).toHaveLength(3);
    return {
      running, read, members,
      stop: () => docker(["exec", anchor, "sh", "-ceu", 'kill -TERM "$1"', "fence", wrapper![1]!]),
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
    poolImage = await docker(["image", "inspect", "--format", "{{.Id}}", pgbouncer]);
    expect(poolImage).toMatch(/^sha256:[a-f0-9]{64}$/u);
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
    const evePackage = join(candidate.snapshotRoot, "node_modules/eve");
    evePackagePath = join("/workspace", relative(candidate.snapshotRoot, realpathSync(evePackage)));
    worldPackagePath = join("/workspace", relative(candidate.snapshotRoot,
      realpathSync(join(candidate.snapshotRoot, "node_modules/@workflow/world-postgres"))));
    const { bin } = JSON.parse(readFileSync(join(evePackage, "package.json"), "utf8")) as { bin: { eve: string } };
    const eveBin = relative(candidate.snapshotRoot, realpathSync(join(evePackage, bin.eve)));
    expect(eveBin).toMatch(/^node_modules\//u);
    eveCliPath = join("/workspace", eveBin);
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
      "-addext", `subjectAltName=DNS:${dbHost},DNS:${poolHost}`, "-keyout", join(tls, "db.key"), "-out", join(tls, "db.crt"),
    ], { env });
    cpSync(join(tls, "db.crt"), join(root, "db.crt"));
    mkdirSync(join(root, "empty"));
    writeFileSync(join(root, "eve"), 'void import("/tree.cjs");\n');
    writeFileSync(join(root, "tree.cjs"), startupTree);
    expect(await findNamed("network", networkName)).toBe("");
    networkPlanned = true;
    const networkId = await docker(["network", "create", "--internal", "--label", `${label}=${nonce}`, networkName]);
    expect(networkId).toMatch(idPattern);
    network = networkId;
    db = await create(dbImage, [
      "--network-alias", dbHost, "--network-alias", alternateHost, "--env", "POSTGRES_PASSWORD",
      "--mount", "type=tmpfs,target=/var/lib/postgresql/data", "--mount", `type=bind,src=${tls},dst=/cert,readonly`,
      "--entrypoint", "sh",
    ], ["-ceu",
      "install -o postgres -g postgres -m 600 /cert/db.key /tmp/db.key; cp /cert/db.crt /tmp/db.crt; " +
      "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_key_file=/tmp/db.key -c ssl_cert_file=/tmp/db.crt",
    ], { POSTGRES_PASSWORD: password });
    await until(() => docker(["exec", db, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).catch(() => undefined),
      30_000, "Postgres 16 did not accept TCP connections");
    expect(await sql("SHOW server_version_num")).toMatch(/^16\d{4}$/u);
  }, 30 * 60_000);

  afterEach(async () => { for (const [name, planned] of containers) if (planned.id !== db) await remove(name, planned); });
  afterAll(async () => {
    try {
      const clean = await Promise.allSettled([...containers].map(([name, planned]) => remove(name, planned)));
      clean.push(...await Promise.allSettled([removeNetwork()]));
      for (const attempt of clean) if (attempt.status === "rejected") throw attempt.reason;
      if (imageBefore) expect(await snapshot()).toBe(imageBefore);
    } catch (error) {
      console.info("Unverified fixture identities:", { nonce, networkName, network, image, containers: [...containers] });
      throw error;
    } finally {
      try {
        if (discardRuntime !== undefined) expect(await discardRuntime(), `Could not discard exact runtime image ${image}`).toBe(true);
      } finally {
        if (root) rmSync(root, { recursive: true, force: true });
      }
    }
  }, 120_000);

  test("refuses loader and trust overrides before the task's reaping or database checks", async () => {
    for (const [key, value] of Object.entries({
      NODE_OPTIONS: "--no-warnings", NODE_PATH: "", NODE_EXTRA_CA_CERTS: "/eden-db.crt",
      NODE_TLS_REJECT_UNAUTHORIZED: "1", SSL_CERT_FILE: "/eden-db.crt", SSL_CERT_DIR: "/etc/ssl/certs",
    })) {
      await exit(await task("serve", { init: false, env: [`${key}=${value}`] }), 75, `EDEN_AWS_FENCE_ENV ${key}`);
    }
  }, 40_000);

  test("uses verified TLS, runs World setup quietly, and stops Eve on TERM without Node on PATH", async () => {
    const noInit = await task("serve", { init: false, tree: true });
    await exit(noInit, 75, "EDEN_AWS_FENCE_INIT");
    const wrongName = await task("serve", { tree: true, dbUrl: url.replace(dbHost, alternateHost) });
    await exit(wrongName, 75, connect);
    const wrongPassword = await task("serve", { tree: true, dbUrl: url.replace(password, "wrong-password") });
    await exit(wrongPassword, 75, connect);
    const downgrade = await task("serve", { tree: true, dbUrl: url.replace("verify-full", "no-verify") });
    await exit(downgrade, 75, config);
    const ambiguous = await task("serve", { tree: true, dbUrl: `${url}&application_name=two words` });
    await exit(ambiguous, 75, config);
    const override = await task("serve", { tree: true, env: ["PGPORT=5432"] });
    await exit(override, 75, config);
    await exit(await task("serve", { dbUrl: null }), 75, config);
    await exit(await task(undefined), 75, config);
    const env = ["PATH=/usr/bin:/bin", "NODE_NO_WARNINGS=1"];
    const migration = await task("migrate", { env });
    await exit(migration, 0, "");
    expect(await sql("SELECT to_regclass('workflow_drizzle.workflow_migrations') IS NOT NULL")).toBe("t");
    const service = await task("serve", { env });
    await until(async () => {
      const ready = await docker([
        "exec", service, runtimeNode, "-e",
        "fetch('http://127.0.0.1:8080/eve/v1/health',{signal:AbortSignal.timeout(1000)}).then(async r=>{const b=await r.json();if(r.ok&&b.status==='ready'&&b.workflowId)console.log('ready')}).catch(()=>{})",
      ]).catch(() => undefined);
      return ready === "ready" ? true : undefined;
    }, 70_000, "The unmodified Eve supervisor did not serve its health route");
    expect(await sql(lockPidSql)).toMatch(/^\d+$/u);
    await stop(service);
    await exit(service, 0);
    await until(async () => (await sql(lockPidSql)) === "" ? true : undefined, 3000, "Eve did not release its fence on stop");
  }, 130_000);

  test("reports missing Eve and World packages as configuration errors", async () => {
    await exit(await task("serve", { without: "eve" }), 75, config);
    await exit(await task("migrate", { without: "world" }), 75, config);
  }, 25_000);

  test("refuses reuse of a transaction-pooled session and kills the holder when its nonce is reset", async () => {
    const pool = await startPool("transaction");
    const holder = await startTree(false, poolUrl);
    const owner = await sql(lockPidSql);
    expect(owner).toMatch(/^\d+$/u);

    await exit(await task("serve", { tree: true, dbUrl: poolUrl }), 75, pooled, 10_000);
    expect(await sql(lockPidSql)).toBe(owner);
    expect((await holder.members()).split("\n")).toHaveLength(3);

    const started = performance.now();
    expect(await docker([
      "exec", pool, "/bin/sh", "-ceu",
      'export PGPASSWORD="$POSTGRES_PASSWORD" PGSSLMODE=verify-full PGSSLROOTCERT=/tmp/db.crt; ' +
      'exec psql -wqAt -h "$1" -U postgres -d postgres -v ON_ERROR_STOP=1 -c "RESET eden.aws_fence_nonce; SELECT pg_backend_pid()"',
      "pool-psql", poolHost,
    ])).toBe(owner);
    expect(await until(() => Promise.race([holder.running.status, delay(50, undefined)]),
      7800, "The process group did not stop after losing its session nonce")).toBe(76);
    const elapsed = Math.round(performance.now() - started);
    expect(elapsed).toBeLessThan(8000);
    expect((await holder.read()).split("\n").at(-1)).toBe(lost);
    expect(await holder.members()).toBe("");
    expect(await sql(lockPidSql)).toBe(owner);
    await exit(await task("serve", { tree: true, dbUrl: poolUrl }), 75, pooled, 10_000);
    console.info(`Fence nonce reset: ${elapsed} ms to exit while the pooled backend still held the lock`);
  }, 75_000);

  test("returns busy when session pooling gives the contender a separate backend", async () => {
    await startPool("session");
    const holder = await task("serve", { tree: true, dbUrl: poolUrl });
    await waitForLog(() => logs(holder), /^LEAF \d+$/mu);
    await contend("serve", poolUrl);
    await stop(holder);
    await exit(holder, 42);
  }, 105_000);

  test("refuses migration while Eve holds the lock, and waits the full grace before takeover", async () => {
    const first = await task("serve", { tree: true });
    await waitForLog(() => logs(first), /^LEAF \d+$/mu);
    await contend("migrate");
    const next = await task("serve", { tree: true });
    await delay(500);
    expect(await logs(next)).toBe("");
    const previous = await observeLock();
    expect(previous.pid).toMatch(/^\d+$/u);
    let earliest = previous.before;
    await docker(["container", "kill", "--signal=KILL", first]);
    const latest = await until(async () => {
      const observation = await observeLock();
      if (observation.pid && observation.pid !== previous.pid) return observation.after;
      earliest = observation.before;
      return undefined;
    }, 8000, "No replacement held the lock after the first task stopped");
    const started = await waitForLog(() => logs(next), /^EVE_STARTED \d+ (\d+\.\d+)$/mu);
    const startMs = Math.round(Number(started[1]) * 1000);
    console.info(`Fence takeover: ${startMs - latest}–${startMs - earliest} ms after lock handoff`);
    expect(startMs - earliest).toBeGreaterThanOrEqual(15_000);
    expect(startMs - latest).toBeGreaterThanOrEqual(14_500);
    expect(startMs - earliest).toBeLessThan(18_000);
    await waitForLog(() => logs(next), /^LEAF \d+$/mu);
    await stop(next);
    await exit(next, 42);
  }, 155_000);

  test("retains the lock through TERM until descendants exit in a surviving container", async () => {
    const tree = await startTree(true);
    const owner = await sql(lockPidSql);
    expect(owner).toMatch(/^\d+$/u);
    await tree.stop();
    await waitForLog(tree.read, /^EVE_TERM$/mu, 2000);
    expect(await tree.members()).toContain("/tree.cjs leaf");
    expect(await sql(lockPidSql)).toBe(owner);
    expect(await tree.running.status).toBe(42);
    expect(await tree.members()).toBe("");
    await until(async () => (await sql(lockPidSql)) === "" ? true : undefined, 3000, "TERM did not release the fence last");
  }, 50_000);

  test("replaces a dead holder after its network is disconnected", async () => {
    const holder = await task("serve", { tree: true });
    await waitForLog(() => logs(holder), /^LEAF \d+$/mu);
    const previous = await observeLock();
    expect(previous.pid).toMatch(/^\d+$/u);
    await docker(["network", "disconnect", network, holder]);
    expect(await sql(lockPidSql)).toBe(previous.pid);

    const replacement = await task("serve", { tree: true });
    const [handoff, oldOutput] = await Promise.all([
      until(async () => {
        const observation = await observeLock();
        return observation.pid && observation.pid !== previous.pid ? observation : undefined;
      }, 30_000, "The disconnected holder's server session did not release the fence"),
      exit(holder, 76),
    ]);
    expect(oldOutput.split("\n").at(-1)).toBe(lost);
    const started = await waitForLog(() => logs(replacement), /^EVE_STARTED \d+ (\d+\.\d+)$/mu);
    const startMs = Math.round(Number(started[1]) * 1000);
    const lockMs = handoff.after - previous.after;
    const takeoverMs = startMs - previous.after;
    console.info(`Fence disconnected holder: ${lockMs} ms to replacement lock, ${takeoverMs} ms to Eve start (upper bounds)`);
    expect(lockMs).toBeLessThanOrEqual(30_000);
    expect(takeoverMs).toBeLessThanOrEqual(45_000);
    expect(startMs - handoff.after).toBeGreaterThanOrEqual(14_500);
    await waitForLog(() => logs(replacement), /^LEAF \d+$/mu);
    await stop(replacement);
    await exit(replacement, 42);
  }, 110_000);

  test("refuses Eve while the real migration is blocked in Postgres", async () => {
    await exit(await task("migrate"), 0, "");
    const blocker = attached(["exec", "-i", ...adminArgs().slice(1)]);
    try {
      blocker.child.stdin.write("BEGIN; LOCK TABLE workflow_drizzle.workflow_migrations IN ACCESS EXCLUSIVE MODE; SELECT 'BLOCKED';\n");
      await waitForLog(async () => blocker.output(), /^BLOCKED$/mu, 5000);
      const migration = await task("migrate");
      await until(async () => (await sql(
        "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%workflow_migrations%'",
      )) === "1" ? true : undefined, 25_000, "The setup script did not run under the wrapper");
      await contend("serve");
      blocker.child.stdin.end("ROLLBACK;\n\\q\n");
      await exit(migration, 0, "");
    } finally {
      if (!blocker.child.stdin.destroyed && !blocker.child.stdin.writableEnded) blocker.child.stdin.end("ROLLBACK;\n\\q\n");
      expect(await blocker.status).toBe(0);
    }
  }, 160_000);

  test.each(["backend termination", "network loss"] as const)("SIGKILLs every group member on %s", async (fault) => {
    const { running, members } = await startTree(false);
    const pid = fault === "backend termination" ? await sql(lockPidSql) : undefined;
    if (pid !== undefined) expect(pid).toMatch(/^\d+$/u);
    const started = performance.now();
    try {
      if (pid === undefined) {
        await docker(["pause", db]);
      } else {
        expect(await sql(`SELECT pg_terminate_backend(${pid})`)).toBe("t");
      }
      const status = await until(async () => Promise.race([running.status, delay(50, undefined)]),
        7800, "The process group did not stop in the heartbeat bound");
      const elapsed = performance.now() - started;
      console.info(`Fence ${fault}: ${Math.round(elapsed)} ms to exit`);
      expect(elapsed).toBeLessThanOrEqual(7800);
      expect(status).toBe(76);
      expect(running.output().split("\n").at(-1)).toBe(lost);
      expect(await members()).toBe("");
    } finally {
      if (fault === "network loss") await docker(["unpause", db]);
    }
  }, 45_000);
});

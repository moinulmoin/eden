import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const fixture = import.meta.dirname;
const egress = fileURLToPath(new URL("../../packages/cli/docker-sandbox-egress/", import.meta.url));
const entry = "/opt/eden-fixture/peer.mjs";
const ipc = "/run/eden-proxy";
const prefix = process.argv[2];
const nonce = randomUUID();
const key = "dev.eden.sandbox-egress-proof";
const label = key + "=" + nonce;
const postgresBase = "postgres:16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a";
const hardened = [
  "--user", "1000:1000", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--ipc", "private", "--cpus", "1", "--memory", "1g", "--memory-swap", "1g", "--pids-limit", "256",
];
const cancel = new globalThis.AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => cancel.abort());

async function proof() {
  assert.match(prefix ?? "", /^eden-sbx-[a-z0-9]+(?:-[a-z0-9]+)*$/u);
  assert.ok(prefix.length <= 48, "short fixture prefix required");
  const stem = prefix + "-" + nonce.slice(0, 8);
  const root = await mkdtemp(join(tmpdir(), stem + "-"));
  const owned = [];
  const options = { encoding: "utf8", timeout: 180_000, maxBuffer: 2 * 1024 * 1024 };
  let docker;

  async function read(kind, ref) {
    const output = await docker(kind, "inspect", ref);
    return JSON.parse(output)[0];
  }

  async function create(kind, role, command) {
    cancel.signal.throwIfAborted();
    const name = stem + "-" + role;
    const receipt = { kind, name, id: undefined };
    owned.push(receipt);
    await docker(...command(name));
    const object = await read(kind, name);
    assert.equal((object.Config?.Labels ?? object.Labels)?.[key], nonce);
    receipt.id = object.Id ?? object.Name;
    return { id: receipt.id, name };
  }

  async function diskCheck() {
    if (process.platform !== "darwin") return;
    const volume = "/System/Volumes/Data";
    process.stdout.write((await exec("df", ["-h", volume], options)).stdout);
    const availableKiB = Number((await exec("df", ["-Pk", volume], options)).stdout.trim()
      .split("\n").at(-1).trim().split(/\s+/u)[3]);
    assert.ok(availableKiB >= 8 * 1024 * 1024, "stop: fewer than 8 GiB free on the Mac data volume");
  }

  async function build(role, context) {
    await diskCheck();
    return create("image", role, (name) => ["build", "--label", label, "--tag", name, context]);
  }

  async function network(role, ...args) {
    return create("network", role, (name) => ["network", "create", "--label", label, ...args, name]);
  }

  async function container(role, flags, image, ...args) {
    const receipt = await create("container", role,
      (name) => ["create", "--pull", "never", "--label", label, "--name", name, ...flags, image, ...args]);
    await docker("container", "start", receipt.id);
    return receipt.id;
  }

  async function ready(role, check) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (cancel.signal.aborted) throw new Error("fixture interrupted");
      if (await check().catch(() => false)) return;
      await setTimeout(250, undefined, { signal: cancel.signal });
    }
    throw new Error(role + " did not become ready");
  }

  async function cleanup() {
    const failed = [];
    for (const receipt of owned.reverse()) {
      const { kind, name, id } = receipt;
      try {
        let current;
        try {
          current = await read(kind, name);
        } catch (error) {
          if (/\bno such\b|\bnot found\b/iu.test(error.stderr ?? "")) continue;
          throw error;
        }
        assert.equal((current.Config?.Labels ?? current.Labels)?.[key], nonce);
        if (id) assert.equal(current.Id ?? current.Name, id);
        const flags = kind === "container" ? ["--force"] : [];
        await docker(kind, "rm", ...flags, kind === "container" ? current.Id : name);
      } catch {
        failed.push(kind + ":" + name);
      }
    }
    await rm(root, { recursive: true, force: true });
    if (failed.length) throw new Error("cleanup not proved for " + failed.join(", "));
  }

  try {
    const initial = async (...args) => (await exec("docker", args, options)).stdout.trim();
    const host = process.env.DOCKER_HOST || await initial(
      "context", "inspect", await initial("context", "show"), "--format", "{{.Endpoints.docker.Host}}",
    );
    assert.match(host, /^unix:\/\/\/[^ \r\n]+$/u, "select a local Unix Docker engine");
    const config = join(root, "client");
    await mkdir(config);
    await writeFile(join(config, "config.json"), JSON.stringify({
      cliPluginsExtraDirs: [join(process.env.DOCKER_CONFIG || join(homedir(), ".docker"), "cli-plugins")],
    }));
    docker = async (...args) => (await exec("docker", ["--config", config, "--host", host, ...args], {
      ...options,
      env: { PATH: process.env.PATH, HOME: homedir(), TMPDIR: tmpdir(), LC_ALL: "C" },
    })).stdout.trim();
    const engine = JSON.parse(await docker("version", "--format", "{{json .Server}}"));
    assert.equal(engine.Os, "linux");
    assert.ok(Number(engine.Version.split(".")[0]) >= 28);
    process.stdout.write("Docker Engine " + engine.Version + " linux/" + engine.Arch + "\n");

    const workerContext = join(root, "worker");
    const dbContext = join(root, "db");
    await mkdir(workerContext);
    await mkdir(dbContext);
    const [from] = (await readFile(join(egress, "Dockerfile"), "utf8")).split("\n");
    assert.match(from, /^FROM node:24-bookworm@sha256:[0-9a-f]{64}$/u);
    await writeFile(join(workerContext, "Dockerfile"), from + "\n" +
      "COPY peer.mjs registries.sh relay.mjs sockets.mjs /opt/eden-fixture/\nUSER 1000:1000\n");
    for (const name of ["relay.mjs", "sockets.mjs"]) await copyFile(join(egress, name), join(workerContext, name));
    for (const name of ["peer.mjs", "registries.sh"]) await copyFile(join(fixture, name), join(workerContext, name));
    await writeFile(join(dbContext, "Dockerfile"), "FROM " + postgresBase + "\n");
    const workerImage = await build("worker-image", workerContext);
    const dbImage = await build("db-image", dbContext);
    const proxyImage = await build("proxy-image", egress);
    process.stdout.write("Built worker " + workerImage.id + ", database " + dbImage.id + ", proxy " + proxyImage.id + "\n");

    const app = await network("app");
    const control = await network("control", "--internal");
    const gateway = (await read("network", app.id)).IPAM.Config[0].Gateway;
    assert.match(gateway, /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/u);
    const runEndpoint = (role, networkName, host, port) => container(
      role, ["--network", networkName, ...hardened], workerImage.id,
      "node", entry, "listen", host, String(port),
    );
    const hostListener = await runEndpoint("gateway", "host", gateway, 0);
    const appListener = await runEndpoint("app", app.name, "0.0.0.0", 443);
    const broker = await runEndpoint("broker", control.name, "0.0.0.0", 17800);
    const db = await container("postgres", [
      "--network", app.name, "--tmpfs", "/var/lib/postgresql/data:size=128m,nosuid,nodev",
      "--env", "POSTGRES_HOST_AUTH_METHOD=trust",
    ], dbImage.id);
    const peerCommand = (id, ...args) => docker("exec", id, "node", entry, ...args);
    const ip = async (id, name) => (await read("container", id)).NetworkSettings.Networks[name].IPAddress;
    await ready("Postgres", () => docker("exec", db, "pg_isready", "-h", "127.0.0.1"));
    await ready("gateway listener", async () => /^[0-9]+$/u.test(await docker("logs", hostListener)));
    const gatewayPort = Number(await docker("logs", hostListener));
    const appIp = await ip(appListener, app.name);
    const dbIp = await ip(db, app.name);
    const brokerIp = await ip(broker, control.name);
    await peerCommand(appListener, "alive", gateway, String(gatewayPort));
    await peerCommand(appListener, "alive", appIp, "443");
    await peerCommand(appListener, "alive", dbIp, "5432");
    await peerCommand(broker, "alive", brokerIp, "17800");
    process.stdout.write("Live controls: host gateway, app, Postgres " +
      await docker("exec", db, "psql", "-U", "postgres", "-tAc", "show server_version") + ", broker\n");

    const targets = JSON.stringify([
      ["gateway", gateway, gatewayPort], ["app", appIp, 443], ["postgres", dbIp, 5432],
      ["broker", brokerIp, 17800], ["metadata", "169.254.169.254", 80], ["peer", "127.0.0.1", 17802],
    ]);

    for (const policy of ["none", "registries", "public"]) {
      if (cancel.signal.aborted) throw new Error("fixture interrupted");
      let proxy, volume;
      const workerFlags = [];
      if (policy !== "none") {
        const outbound = await network(policy + "-egress");
        volume = await create("volume", policy + "-ipc", (name) =>
          ["volume", "create", "--label", label, name]);
        proxy = await container(policy + "-proxy", [
          "--network", outbound.name, ...hardened,
          "--mount", "type=volume,source=" + volume.name + ",target=" + ipc,
        ], proxyImage.id, policy, ipc + "/proxy.sock");
        const config = await read("container", proxy);
        assert.deepEqual(Object.keys(config.NetworkSettings.Networks), [outbound.name]);
        assert.deepEqual(Object.keys((await read("network", outbound.id)).Containers), [proxy]);
        assert.deepEqual(Object.keys(config.HostConfig.PortBindings ?? {}), []);
        assert.deepEqual(config.Mounts.map(({ Name, Destination, RW }) => [Name, Destination, RW]), [[volume.name, ipc, true]]);
        await ready(policy + " proxy", () => docker("exec", proxy, "test", "-S", ipc + "/proxy.sock").then(() => true));
        assert.equal(await docker("exec", proxy, "ls", "-A", ipc), "proxy.sock");
        assert.equal(await docker("exec", proxy, "stat", "-c", "%F:%u:%a", ipc + "/proxy.sock"), "socket:1000:600");
        const tcp = await docker("exec", proxy, "sh", "-c", "cat /proc/net/tcp; if test -r /proc/net/tcp6; then cat /proc/net/tcp6; fi");
        const listeners = tcp.split("\n").map((line) => line.trim().split(/\s+/u))
          .filter((row) => row[3] === "0A" && !row[1].startsWith("0B00007F:"));
        assert.equal(listeners.length, 0, "only Docker's embedded DNS may have a TCP listener");
        workerFlags.push(
          "--mount", "type=volume,source=" + volume.name + ",target=" + ipc + ",readonly",
          "--env", "HTTPS_PROXY=http://127.0.0.1:17801", "--env", "https_proxy=http://127.0.0.1:17801",
        );
      }

      async function worker(role) {
        const id = await container(policy + "-" + role, [
          "--network", "none", ...hardened, "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m",
          "--env", "HOME=/tmp/home", ...workerFlags,
        ], workerImage.id, "node", entry, "worker", policy, role);
        const config = await read("container", id);
        assert.equal(config.HostConfig.NetworkMode, "none");
        assert.equal(config.HostConfig.IpcMode, "private");
        assert.equal(config.HostConfig.ReadonlyRootfs, true);
        assert.deepEqual(config.HostConfig.CapDrop, ["ALL"]);
        assert.deepEqual(Object.keys(config.NetworkSettings.Networks), ["none"]);
        assert.deepEqual(config.Mounts.filter((mount) => mount.Type !== "tmpfs")
          .map(({ Name, Destination, RW }) => [Name, Destination, RW]), volume ? [[volume.name, ipc, false]] : []);
        await ready(policy + " " + role, async () => (await docker("logs", id)) === "ready");
        return id;
      }
      const peer = await worker("peer");
      const subject = await worker("subject");
      await peerCommand(peer, "alive", "127.0.0.1", "17802");
      await peerCommand(subject, "probe", policy, targets);
      if (policy === "registries") {
        process.stdout.write(await docker("exec", subject, "sh", "/opt/eden-fixture/registries.sh") + "\n");
      }
      if (policy === "public") {
        await docker("exec", subject, "sh", "-ec",
          "curl -fsS --max-time 25 https://example.org/ -o /tmp/example && grep -q 'Example Domain' /tmp/example");
      }
      if (proxy) {
        await docker("container", "stop", "--time", "1", proxy);
        await peerCommand(subject, "proxy-down");
      }
      await docker("container", "stop", "--time", "1", subject, peer);
      process.stdout.write(policy + ": isolation and egress expectations passed\n");
    }

    const dnsNet = await network("dns-check", "--internal");
    const witness = await container("dns-witness", ["--network", dnsNet.name, ...hardened],
      workerImage.id, "node", entry, "resolver-witness");
    await ready("DNS witness", async () => (await docker("logs", witness)) === "ready");
    const witnessIp = await ip(witness, dnsNet.name);
    const dnsIpc = await create("volume", "dns-ipc", (name) => ["volume", "create", "--label", label, name]);
    const dnsProxy = await container("dns-proxy", [
      "--network", dnsNet.name, "--dns", witnessIp, ...hardened,
      "--mount", "type=volume,source=" + dnsIpc.name + ",target=" + ipc,
    ], proxyImage.id, "public", ipc + "/proxy.sock");
    await ready("DNS test proxy", () => docker("exec", dnsProxy, "test", "-S", ipc + "/proxy.sock").then(() => true));
    await docker("exec", dnsProxy, "node", "-e", [
      'const socket = require("node:net").createConnection({host:process.argv[1],port:443});',
      'socket.setTimeout(1000,()=>socket.destroy(new Error("fixture TCP witness unavailable")));',
      'socket.on("connect",()=>socket.end());',
    ].join(""), witnessIp);
    const dnsWorker = await container("dns-worker", [
      "--network", "none", ...hardened, "--mount", "type=volume,source=" + dnsIpc.name + ",target=" + ipc + ",readonly",
    ], workerImage.id, "node", entry, "worker", "public", "subject");
    await peerCommand(dnsWorker, "dns-probe");
    assert.deepEqual((await docker("logs", witness)).split("\n").sort(),
      ["accepted", "mixed 1", "mixed 28", "private 1", "private 28", "ready"]);
    process.stdout.write("public: live DNS private and mixed answers refused before dial\n");
  } finally {
    await cleanup();
  }
}

try {
  await proof();
  process.stdout.write("Docker sandbox egress proof passed; owned fixtures removed.\n");
} catch (error) {
  process.stderr.write(JSON.stringify({
    code: "EVE_DOCKER_SANDBOX_ISOLATION",
    remediation: "Check Docker, disk space, and the failed fixture step; rerun the egress proof.",
    message: error.message,
  }) + "\n");
  process.exitCode = 1;
}

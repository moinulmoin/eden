import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { existsSync, lstatSync, readdirSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import process from "node:process";
import { setTimeout } from "node:timers";

const ipc = "/run/eden-proxy";
const socketPath = ipc + "/proxy.sock";
const relayPort = 17801;
const peerPort = 17802;
const relayUrl = "http://127.0.0.1:" + relayPort;
const relay = { host: "127.0.0.1", port: relayPort };

async function endpoint(host, port, onConnection = () => {}) {
  const server = createServer((socket) => {
    onConnection();
    socket.on("error", () => socket.destroy());
    socket.end("fixture\n");
  }).listen(port, host);
  await once(server, "listening");
  return server.address().port;
}

async function resolverWitness() {
  const ipv4 = Object.values(networkInterfaces()).flat()
    .find((address) => address.family === "IPv4" && !address.internal).address;
  const dns = createSocket("udp4");
  const privateV4 = Buffer.from(ipv4.split(".").map(Number));
  let droppedQuery = false;
  const typeRecords = (kind, type) => {
    if (type === 1) return kind === "mixed" ? [Buffer.from([93, 184, 216, 34]), privateV4] : [privateV4];
    if (type === 28) return [
      Buffer.from(kind === "private" ? "fd000000000000000000000000000001" : "26062800022000010000000000000001", "hex"),
    ];
    return [];
  };
  dns.on("message", (query, peer) => {
    for (const kind of ["private", "mixed", "timeout"]) {
      const name = Buffer.concat([Buffer.from([kind.length]), Buffer.from(kind), Buffer.from("\x04test\x00")]);
      const offset = 12 + name.length;
      if (query.length < offset + 4 || !query.subarray(12, offset).equals(name)) continue;
      const type = query.readUInt16BE(offset);
      if (kind === "timeout" && type === 1 && !droppedQuery) {
        droppedQuery = true;
        process.stdout.write("timeout dropped 1\n");
        return;
      }
      const answers = typeRecords(kind, type).map((bytes) => Buffer.concat([
        Buffer.from([0xc0, 0x0c, 0, type, 0, 1, 0, 0, 0, 1, 0, bytes.length]), bytes,
      ]));
      const response = Buffer.concat([
        query.subarray(0, 2), Buffer.from([0x81, 0x80, 0, 1, 0, answers.length, 0, 0, 0, 0]),
        query.subarray(12, offset + 4), ...answers,
      ]);
      dns.send(response, peer.port, peer.address);
      if (answers.length) process.stdout.write(kind + " " + type + "\n");
      return;
    }
  });
  dns.bind(53, ipv4);
  await once(dns, "listening");
  await endpoint(ipv4, 443, () => process.stdout.write("accepted\n"));
  process.stdout.write("ready\n");
}

function canConnect(options) {
  return new Promise((resolve) => {
    const socket = createConnection(options);
    function done(ok) {
      socket.destroy();
      resolve(ok);
    }
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(1200, () => done(false));
  });
}

function connectStatus(target, authority, timeout = 5000) {
  const socket = createConnection(target);
  let data = "";
  socket.on("data", (chunk) => { data += chunk.toString("ascii"); });
  socket.on("error", () => socket.destroy());
  socket.once("connect", () => socket.end("CONNECT " + authority + " HTTP/1.0\r\n\r\n"));
  socket.setTimeout(timeout, () => socket.destroy());
  return new Promise((resolve) => {
    socket.once("close", () => resolve(Number(/^HTTP\/1\.1 ([0-9]{3}) /u.exec(data)?.[1] ?? 0)));
  });
}

const [command, first, second] = process.argv.slice(2);
if (command === "listen") {
  process.stdout.write(String(await endpoint(first, Number(second))) + "\n");
} else if (command === "alive") {
  assert.equal(await canConnect({ host: first, port: Number(second) }), true);
} else if (command === "resolver-witness") {
  await resolverWitness();
} else if (command === "dns-probe") {
  for (const name of ["private.test", "mixed.test"]) {
    assert.equal(await connectStatus(relay, name + ":443"), 403, name + " must be refused");
  }
  assert.equal(await connectStatus(relay, "timeout.test:443", 11_000), 403, "retried DNS answer must be checked");
} else if (command === "worker") {
  if (first === "peer") {
    writeFileSync("/tmp/peer-marker", "one worker only");
    await endpoint("127.0.0.1", peerPort);
  }
  process.stdout.write("ready\n");
  setTimeout(() => process.exit(0), 600_000);
} else if (command === "probe") {
  const policy = first;
  const targets = JSON.parse(second);
  assert.equal(process.getuid(), 1000);
  assert.equal(process.getgid(), 1000);
  const addresses = Object.values(networkInterfaces()).flat();
  assert.ok(addresses.some((address) => address.address === "127.0.0.1"));
  assert.ok(addresses.every((address) => address.internal), "only loopback may be present");
  assert.equal(existsSync("/var/run/docker.sock"), false);
  assert.equal(existsSync("/tmp/peer-marker"), false);
  await Promise.all(targets.map(async ([role, host, port]) => {
    assert.equal(await canConnect({ host, port }), false, "direct reachability: " + role);
  }));
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  await assert.rejects(resolver.resolve4("github.com."), "direct worker DNS must not work");
  if (policy === "none") {
    assert.equal(Object.keys(process.env).some((key) => /^(?:https?|all|no)_proxy$/iu.test(key)), false);
    assert.equal(existsSync(socketPath), false);
    assert.equal(await canConnect({ host: "127.0.0.1", port: relayPort }), false);
  } else {
    assert.equal(process.env.HTTPS_PROXY, relayUrl);
    assert.equal(process.env.https_proxy, relayUrl);
    assert.deepEqual(readdirSync(ipc), ["proxy.sock"]);
    assert.throws(() => writeFileSync(ipc + "/should-not-exist", "fixture", { flag: "wx" }), { code: "EROFS" });
    for (const [role, host, port] of targets) {
      for (const candidatePort of new Set([443, port])) {
        assert.equal(await connectStatus(relay, host + ":" + candidatePort), 403, "proxied reachability: " + role);
      }
    }
    assert.equal(await connectStatus({ path: socketPath }, "[::1]:443"), 403);
    if (policy === "registries") {
      assert.equal(await connectStatus(relay, "example.org:443"), 403);
    }
  }
} else if (command === "proxy-down") {
  assert.throws(() => lstatSync(socketPath), { code: "ENOENT" });
  assert.equal(await canConnect(relay), true, "relay still listens after proxy shutdown");
  assert.equal(await connectStatus(relay, "github.com:443"), 0);
} else if (command === "relay-live") {
  assert.equal(await connectStatus(relay, "example.org:443"), 403);
} else {
  throw new Error("Unknown fixture action");
}

import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { startEgressProxy } from "../packages/cli/docker-sandbox-egress/proxy.mjs";
import { startEgressRelay } from "../packages/cli/docker-sandbox-egress/relay.mjs";

const prefix = "EVE_DOCKER_SANDBOX_EGRESS_";
const v4 = "93.184.216.34";
const v6 = "2606:2800:220:1::1";
const connect = (authority) => "CONNECT " + authority + " HTTP/1.1\r\n\r\n";

function client(target) {
  const socket = createConnection(target);
  const chunks = [];
  const response = new Promise((resolve, reject) => {
    socket.once("close", () => resolve(Buffer.concat(chunks).toString()));
    socket.on("error", (error) => {
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") reject(error);
    });
  });
  socket.setTimeout(3000, () => socket.destroy(new Error("fixture connection timed out")));
  socket.on("data", (chunk) => chunks.push(chunk));
  return { socket, response };
}

async function exchange(target, request) {
  const { socket, response } = client(target);
  await once(socket, "connect");
  socket.end(request);
  return response;
}

function denial(response, status, code, remediation = expect.any(String)) {
  expect(response).toMatch(new RegExp("^HTTP/1\\.1 " + status + " "));
  expect(JSON.parse(response.split("\r\n\r\n")[1])).toEqual({
    code: prefix + code,
    remediation,
  });
}

async function fixture(onTestFinished, policy, deps = {}) {
  const dir = await mkdtemp(join(tmpdir(), "eden-sbx-eden-60-"));
  const path = join(dir, "s");
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const proxy = await startEgressProxy(path, policy, deps);
  onTestFinished(() => proxy.close());
  return { path };
}

async function origin(onTestFinished, handle) {
  const sockets = new Set();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    handle(socket);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.close();
    for (const socket of sockets) socket.destroy();
    await once(server, "close");
  });
  return () => createConnection({ host: "127.0.0.1", port: server.address().port, allowHalfOpen: true });
}

function records(a, aaaa) {
  return { resolve4: async () => a, resolve6: async () => aaaa, cancel() {} };
}

test("none cannot start an egress listener, even when invoked directly", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "eden-sbx-eden-60-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "s");
  const exec = promisify(execFile);
  await expect(exec(process.execPath, [
    "packages/cli/docker-sandbox-egress/proxy.mjs", "none", path,
  ])).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringMatching(/^\{"code":"EVE_DOCKER_SANDBOX_EGRESS_PROXY_START","remediation":"[^"]+"\}\n$/u),
  });
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
});

test("the proxy readiness command requires a bounded Unix protocol reply", async ({ onTestFinished }) => {
  let resolutions = 0;
  const live = await fixture(onTestFinished, "registries", {
    newResolver() {
      resolutions++;
      return records([], []);
    },
  });
  const exec = promisify(execFile);
  const probe = (path) => exec(process.execPath, [
    "packages/cli/docker-sandbox-egress/proxy.mjs", "--check", path,
  ], { timeout: 3000 });
  const notReady = {
    code: 1,
    stdout: "",
    stderr: expect.stringMatching(/^\{"code":"EVE_DOCKER_SANDBOX_EGRESS_PROXY_NOT_READY","remediation":"[^"]+"\}\n$/u),
  };
  expect(await probe(live.path)).toEqual({ stdout: "", stderr: "" });
  expect(resolutions).toBe(0);
  await expect(probe(live.path + "-missing")).rejects.toMatchObject(notReady);

  const sockets = new Set();
  const path = live.path + "-not-ready";
  let requests = 0;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.once("data", () => {
      if (++requests === 1) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n{}");
    });
  }).listen(path);
  await once(server, "listening");
  onTestFinished(async () => {
    server.close();
    for (const socket of sockets) socket.destroy();
    await once(server, "close");
  });
  await expect(probe(path)).rejects.toMatchObject(notReady);
  await expect(probe(path)).rejects.toMatchObject(notReady);
  expect(requests).toBe(2);
});

test("registries only resolves the four allowed authorities, without a DNS search suffix", async ({ onTestFinished }) => {
  const lookedUp = [];
  const dial = await origin(onTestFinished, (socket) => socket.end("ok"));
  const target = await fixture(onTestFinished, "registries", {
    newResolver: () => ({
      ...records([v4], []),
      async resolve4(name) {
        lookedUp.push(name);
        return [v4];
      },
    }),
    dial,
  });

  for (const host of ["github.com", "registry.npmjs.org", "pypi.org", "files.pythonhosted.org"]) {
    expect(await exchange(target, connect(host.toUpperCase() + ":443")))
      .toBe("HTTP/1.1 200 Connection Established\r\n\r\nok");
  }
  for (const host of ["example.org", "www.github.com", "github.com.example.org", "notgithub.com"]) {
    denial(await exchange(target, connect(host + ":443")), 403, "DESTINATION");
  }
  expect(lookedUp).toEqual(["github.com.", "registry.npmjs.org.", "pypi.org.", "files.pythonhosted.org."]);
});

test("CONNECT admits DNS names on exactly 443 and rejects other syntax before DNS", async ({ onTestFinished }) => {
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => expect.fail("a refused authority reached DNS"),
  });
  for (const authority of [
    "github.com:80", "github.com:8443", "github.com:0443", "github.com:65536",
    "127.0.0.1:443", "93.184.216.34:443", "127.1:443", "2130706433:443",
    "0177.0.0.1:443", "0x7f000001:443", "[::1]:443", "[2606:2800:220:1::1]:443",
    "[fe80::1%eth0]:443", "[::ffff:127.0.0.1]:443",
  ]) {
    denial(await exchange(target, connect(authority)), 403, "DESTINATION");
  }
  for (const authority of [
    "github.com", "github.com.:443", "https://github.com:443", "github.com:443/path",
    "user@github.com:443", "github%2ecom:443", "github..com:443", "-github.com:443",
  ]) {
    denial(await exchange(target, connect(authority)), 400, "BAD_CONNECT");
  }
});

test("oversized and malformed CONNECT get fixed failures without echoing headers", async ({ onTestFinished }) => {
  const target = await fixture(onTestFinished, "registries", {
    newResolver: () => expect.fail("invalid CONNECT reached DNS"),
  });
  for (const request of [
    "GET https://github.com/ HTTP/1.1\r\n\r\n",
    "CONNECT github.com:443 HTTP/2.0\r\n\r\n",
    "CONNECT github.com:443 HTTP/1.1\r\n broken\r\n\r\n",
    "CONNECT github.com:443 HTTP/1.1\r\nX: a\nb\r\n\r\n",
    "CONNECT github.com:443 HTTP/1.1\r\nContent-Length: 1\r\n\r\nx",
    "CONNECT github.com:443 HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
    "CONNECT github.com:443 HTTP/1.1\r\nIncomplete",
  ]) {
    denial(await exchange(target, request), 400, "BAD_CONNECT");
  }
  const marker = "fixture-marker";
  const response = await exchange(
    target, "CONNECT github.com:443 HTTP/1.1\r\nProxy-Authorization: " + marker.repeat(1024) + "\r\n\r\n",
  );
  denial(response, 431, "HEADER_LIMIT");
  expect(response).not.toContain(marker);
});

test("public rejects each IPv4 special range and known platform address in DNS answers", async ({ onTestFinished }) => {
  let answer;
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => records([answer], []),
    dial: () => expect.fail("a refused address was dialed"),
  });
  for (const address of [
    "0.0.0.0", "0.255.255.254", "10.1.2.3", "100.64.0.0", "100.127.255.255",
    "127.0.0.1", "127.255.255.254", "168.63.129.16", "169.254.0.1", "169.254.169.254",
    "172.16.0.0", "172.31.255.255", "192.0.0.9", "192.0.0.170", "192.0.2.1",
    "192.31.196.1", "192.52.193.1", "192.88.99.2", "192.168.1.1", "192.175.48.1",
    "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1", "224.0.0.1",
    "239.255.255.250", "240.0.0.1", "255.255.255.255",
  ]) {
    answer = address;
    denial(await exchange(target, connect("example.test:443")), 403, "DESTINATION");
  }
});

test("public rejects non-global and special-purpose IPv6 DNS answers", async ({ onTestFinished }) => {
  let answer;
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => records([], [answer]),
    dial: () => expect.fail("a refused address was dialed"),
  });
  for (const address of [
    "::", "::1", "::192.0.2.1", "::ffff:127.0.0.1", "::FFFF:5db8:d822", "::ffff:0:7f00:1",
    "64:ff9b::7f00:1", "64:ff9b:1::7f00:1", "100::1", "100:0:0:1::1", "2001::1",
    "2001:2::1", "2001:10::1", "2001:20::1", "2001:db8::1", "2002:7f00:1::1",
    "2620:4f:8000::1", "3ffe::1", "3fff::1", "5f00::1", "fc00::1", "fd00:ec2::254",
    "fe80::1", "febf::1", "fec0::1", "ff02::1", "2606:2800::1%lo0",
  ]) {
    answer = address;
    denial(await exchange(target, connect("example.test:443")), 403, "DESTINATION");
  }
});

test("mixed, empty, and incomplete DNS answers fail closed even for allowed registry names", async ({ onTestFinished }) => {
  let resolver;
  let dials = 0;
  const target = await fixture(onTestFinished, "registries", {
    newResolver: () => resolver,
    dial() {
      dials++;
      throw new Error("unexpected test dial");
    },
  });
  for (const [a, aaaa] of [
    [[v4, "127.0.0.1"], []], [[v4], [v6, "fd00::1"]], [["10.0.0.1"], [v6]],
    [[], []], [Array(65).fill(v4), []],
  ]) {
    resolver = records(a, aaaa);
    denial(await exchange(target, connect("pypi.org:443")), 403, "DESTINATION");
  }
  for (const code of ["ESERVFAIL", "ETIMEOUT", "ENOTFOUND"]) {
    resolver = {
      ...records([v4], []),
      async resolve6() { throw Object.assign(new Error(), { code }); },
    };
    denial(await exchange(target, connect("pypi.org:443")), 502, "UPSTREAM");
  }
  expect(dials).toBe(0);
});

test.for([
  ["dials the checked literal", [v4], 200],
  ["checks all addresses in the retry", [v4, "10.0.0.1"], 403],
  ["does not try a third time", null, 502],
])("after a DNS timeout the proxy %s", async ([, answer, status], { onTestFinished }) => {
  const queries = [];
  const dialed = [];
  const dial = await origin(onTestFinished, (socket) => socket.end("checked"));
  let aQueries = 0;
  const target = await fixture(onTestFinished, "registries", {
    newResolver: () => ({
      ...records([], []),
      async resolve4(name) {
        queries.push([4, name]);
        if (++aQueries === 1 || !answer) throw Object.assign(new Error(), { code: "ETIMEOUT" });
        return answer;
      },
      async resolve6(name) {
        queries.push([6, name]);
        return [v6];
      },
    }),
    dial(address) {
      dialed.push(address);
      return dial();
    },
  });
  const reply = await exchange(target, connect("pypi.org:443"));
  if (status === 200) expect(reply).toBe("HTTP/1.1 200 Connection Established\r\n\r\nchecked");
  else denial(reply, status, status === 403 ? "DESTINATION" : "UPSTREAM");
  expect(queries).toEqual([[4, "pypi.org."], [6, "pypi.org."], [4, "pypi.org."]]);
  expect(dialed).toEqual(status === 200 ? [{ host: v4, family: 4 }] : []);
});

test.for([
  ["a refused answer", null, false],
  ["a refused partial answer", null, true],
  ["NXDOMAIN", "ENOTFOUND", true],
  ["SERVFAIL", "ESERVFAIL", true],
])("CONNECT does not retry %s into an allowed answer", async ([, code, otherTimedOut], { onTestFinished }) => {
  let aQueries = 0;
  let aaaaQueries = 0;
  let dials = 0;
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => ({
      ...records([], []),
      async resolve4() {
        if (++aQueries > 1) return [v4];
        if (code) throw Object.assign(new Error(), { code });
        return [v4, "10.0.0.1"];
      },
      async resolve6() {
        if (++aaaaQueries === 1 && otherTimedOut) throw Object.assign(new Error(), { code: "ETIMEOUT" });
        return [v6];
      },
    }),
    dial() {
      dials++;
      throw new Error("unexpected test dial");
    },
  });
  denial(await exchange(target, connect("example.test:443")), code ? 502 : 403, code ? "UPSTREAM" : "DESTINATION");
  expect([aQueries, aaaaQueries, dials]).toEqual([1, 1, 0]);
});

test("a fresh CONNECT rechecks DNS but the first dial gets the already-checked literal", async ({ onTestFinished }) => {
  let lookups = 0;
  const seen = [];
  const dial = await origin(onTestFinished, (socket) => socket.pipe(socket));
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => ({
      ...records([], []),
      async resolve4() { return [lookups++ === 0 ? v4 : "127.0.0.1"]; },
      async resolve6() { throw Object.assign(new Error(), { code: "ENODATA" }); },
    }),
    dial(address) {
      seen.push(address);
      return dial();
    },
  });
  expect(await exchange(target, connect("example.test:443") + "early tunnel bytes"))
    .toBe("HTTP/1.1 200 Connection Established\r\n\r\nearly tunnel bytes");
  expect(seen).toEqual([{ host: v4, family: 4 }]);
  expect(lookups).toBe(1);
  denial(await exchange(target, connect("example.test:443")), 403, "DESTINATION");
  expect(lookups).toBe(2);
  expect(seen).toHaveLength(1);
});

test("follows DNS CNAME chains through the resolver and checks terminal addresses", async ({ onTestFinished }) => {
  const dns = createSocket("udp4");
  dns.bind(0, "127.0.0.1");
  await once(dns, "listening");
  onTestFinished(() => dns.close());
  const wireName = (name) => Buffer.concat([
    ...name.split(".").map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
    Buffer.from([0]),
  ]);
  const rr = (name, type, data) => Buffer.concat([
    wireName(name), Buffer.from([0, type, 0, 1, 0, 0, 0, 30, 0, data.length]), data,
  ]);
  let privateAnswer = false;
  const queries = [];
  dns.on("message", (request, peer) => {
    const name = wireName("example.test");
    const offset = 12 + name.length;
    if (!request.subarray(12, offset).equals(name)) return;
    const type = request.readUInt16BE(offset);
    queries.push(type);
    const answers = [
      rr("example.test", 5, wireName("alias.test")),
      rr("alias.test", 5, wireName("terminal.test")),
      type === 1
        ? rr("terminal.test", 1, Buffer.from(privateAnswer ? [127, 0, 0, 1] : [93, 184, 216, 34]))
        : rr("terminal.test", 28, Buffer.from("26062800022000010000000000000001", "hex")),
    ];
    const response = Buffer.concat([
      request.subarray(0, 2), Buffer.from([0x81, 0x80, 0, 1, 0, answers.length, 0, 0, 0, 0]),
      request.subarray(12, offset + 4), ...answers,
    ]);
    dns.send(response, peer.port, peer.address);
  });
  const seen = [];
  const dial = await origin(onTestFinished, (socket) => socket.end("ok"));
  const target = await fixture(onTestFinished, "public", {
    newResolver() {
      const resolver = new Resolver({ timeout: 500, tries: 1 });
      resolver.setServers(["127.0.0.1:" + dns.address().port]);
      return resolver;
    },
    dial(address) {
      seen.push(address);
      return dial();
    },
  });
  expect(await exchange(target, connect("example.test:443"))).toMatch(/^HTTP\/1\.1 200 /u);
  privateAnswer = true;
  denial(await exchange(target, connect("example.test:443")), 403, "DESTINATION");
  expect(queries.sort((a, b) => a - b)).toEqual([1, 1, 28, 28]);
  expect(seen).toEqual([{ host: v4, family: 4 }]);
});

test.for(["registries", "public"])("%s rechecks the new CONNECT after a redirect", async (policy, { onTestFinished }) => {
  const dial = await origin(onTestFinished, (socket) => {
    socket.end("HTTP/1.1 302 Found\r\nLocation: https://refused.test/next\r\n\r\n");
  });
  const queries = [];
  const target = await fixture(onTestFinished, policy, {
    newResolver: () => ({
      ...records([], []),
      async resolve4(name) {
        queries.push(name);
        return [name === "refused.test." ? "10.1.2.3" : v4];
      },
    }),
    dial,
  });
  const first = await exchange(target, connect("pypi.org:443"));
  expect(first).toMatch(/^HTTP\/1\.1 200 /u);
  const location = new URL(/^Location: (.+)$/mu.exec(first)[1]);
  denial(await exchange(target, connect(location.hostname + ":443")), 403, "DESTINATION");
  expect(queries).toEqual(policy === "public" ? ["pypi.org.", "refused.test."] : ["pypi.org."]);
});

test("the relay is IPv4 loopback only and requires the live Unix proxy", async ({ onTestFinished }) => {
  const dialed = [];
  const dial = await origin(onTestFinished, (socket) => socket.pipe(socket));
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => records([], [v6]),
    dial(address) {
      dialed.push(address);
      return dial();
    },
  });
  const relay = await startEgressRelay(target.path, 0);
  onTestFinished(() => relay.close());
  expect(relay.address).toMatchObject({ address: "127.0.0.1", family: "IPv4" });
  const through = { host: "127.0.0.1", port: relay.address.port };
  expect(await exchange(through, connect("example.test:443") + "hello"))
    .toBe("HTTP/1.1 200 Connection Established\r\n\r\nhello");
  expect(dialed).toEqual([{ host: v6, family: 6 }]);
  await expect(startEgressRelay(target.path + "-absent", 0)).rejects.toMatchObject({ code: "ENOENT" });
});

const smallBounds = {
  headerBytes: 8192, headerMs: 1000, connectMs: 1000, tunnelMs: 1000,
  tunnelBytes: 8, concurrency: 1, startsPerMinute: 2,
};

test("the proxy caps connections in use, starts per minute, and combined tunneled bytes", async ({ onTestFinished }) => {
  const remediation = "Wait a minute and retry. If it persists, ask the target operator to reduce egress load.";
  const dial = await origin(onTestFinished, (socket) => socket.pipe(socket));
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => records([v4], []),
    dial,
    bounds: smallBounds,
  });

  const first = client(target);
  await once(first.socket, "connect");
  first.socket.write(connect("example.test:443"));
  expect(String((await once(first.socket, "data"))[0])).toMatch(/^HTTP\/1\.1 200 /u);
  denial(await exchange(target, connect("example.test:443")), 503, "BUSY", remediation);
  first.socket.end("12345");
  expect(await first.response).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
  expect(await exchange(target, connect("example.test:443") + "1234"))
    .toBe("HTTP/1.1 200 Connection Established\r\n\r\n1234");
  denial(await exchange(target, connect("example.test:443")), 503, "BUSY", remediation);
});

test("a partial request and an open tunnel have absolute deadlines", async ({ onTestFinished }) => {
  const dial = await origin(onTestFinished, () => undefined);
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => records([v4], []),
    dial,
    bounds: { ...smallBounds, concurrency: 2, headerMs: 50, tunnelMs: 50 },
  });

  const partial = client(target);
  await once(partial.socket, "connect");
  partial.socket.write("CONNECT ");
  denial(await partial.response, 504, "TIMEOUT");
  const open = client(target);
  await once(open.socket, "connect");
  open.socket.write(connect("example.test:443"));
  expect(await open.response).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
});

test("the proxy waits for both address families and cancels an incomplete lookup", async ({ onTestFinished }) => {
  const pending = Promise.withResolvers();
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => ({
      async resolve4() { return [v4]; },
      resolve6: () => pending.promise,
      cancel: () => pending.reject(new Error("fixture DNS was canceled")),
    }),
    dial: () => expect.fail("dialed an address before the second DNS answer"),
    bounds: { ...smallBounds, connectMs: 50 },
  });
  denial(await exchange(target, connect("example.test:443")), 504, "TIMEOUT");
  await expect(pending.promise).rejects.toThrow("fixture DNS was canceled");
});

test("the origin sees a client half-close even if it precedes the DNS answers", async ({ onTestFinished }) => {
  const lookup = Promise.withResolvers();
  const querying = Promise.withResolvers();
  const dial = await origin(onTestFinished, (socket) => {
    socket.once("end", () => socket.end("origin saw EOF"));
    socket.resume();
  });
  const target = await fixture(onTestFinished, "public", {
    newResolver: () => ({
      ...records([], []),
      resolve4() {
        querying.resolve();
        return lookup.promise;
      },
    }),
    dial,
  });
  const response = exchange(target, connect("example.test:443"));
  await querying.promise;
  await delay(20);
  lookup.resolve([v4]);
  expect(await response).toBe("HTTP/1.1 200 Connection Established\r\n\r\norigin saw EOF");
});

import { Buffer } from "node:buffer";
import { Resolver } from "node:dns/promises";
import { createConnection } from "node:net";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { connectHostname, resolveDestination } from "./policy.mjs";
import { checkProxyReady, checkSocketPath, forward, listen } from "./sockets.mjs";

const limits = Object.freeze({
  headerBytes: 8192,
  headerMs: 5000,
  connectMs: 10_000,
  tunnelMs: 120_000,
  tunnelBytes: 128 * 1024 * 1024,
  concurrency: 64,
  startsPerMinute: 384,
});

const failures = {
  badConnect: ["400 Bad Request", "BAD_CONNECT", "Use CONNECT with a DNS hostname and port 443."],
  blocked: ["403 Forbidden", "DESTINATION", "Choose an allowed HTTPS destination on port 443."],
  headerLimit: ["431 Request Header Fields Too Large", "HEADER_LIMIT", "Reduce the CONNECT headers."],
  upstream: ["502 Bad Gateway", "UPSTREAM", "Check the destination's DNS and HTTPS availability."],
  busy: ["503 Service Unavailable", "BUSY", "Wait a minute and retry. If it persists, ask the target operator to reduce egress load."],
  timeout: ["504 Gateway Timeout", "TIMEOUT", "Retry with a responsive HTTPS destination."],
};
const endOfHeaders = Buffer.from("\r\n\r\n");
const headerLine = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+:[\t\x20-\x7e]*$/u;

function refuse(client, reason) {
  const [status, suffix, remediation] = failures[reason];
  const body = JSON.stringify({ code: "EVE_DOCKER_SANDBOX_EGRESS_" + suffix, remediation });
  client.end(
    "HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Type: application/json\r\n" +
    "Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body,
  );
  const timeout = setTimeout(() => client.destroy(), 250);
  client.once("close", () => clearTimeout(timeout));
  client.resume();
}

export async function startEgressProxy(socketPath, policy, {
  newResolver = () => new Resolver({ timeout: 3000, tries: 1 }),
  dial = (address) => createConnection({
    ...address, port: 443, autoSelectFamily: false, allowHalfOpen: true,
  }),
  bounds = limits,
} = {}) {
  checkSocketPath(socketPath);
  if (policy !== "registries" && policy !== "public") throw new Error("Proxy requires an HTTPS policy");

  let active = 0;
  let started = 0;
  let windowStart = performance.now();
  return listen({ path: socketPath }, bounds.concurrency + 8, (client) => {
    const now = performance.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      started = 0;
    }
    if (active >= bounds.concurrency || started >= bounds.startsPerMinute) {
      refuse(client, "busy");
      return;
    }
    active++;
    started++;
    let phase = "header";
    let resolver;
    let upstream;
    let timer = setTimeout(() => deny("timeout"), bounds.headerMs);
    let released = false;

    function release() {
      if (released || !client.closed || (upstream && !upstream.closed)) return;
      released = true;
      clearTimeout(timer);
      active--;
    }

    function deny(reason) {
      if (phase !== "header" && phase !== "connect") return;
      phase = "denied";
      clearTimeout(timer);
      client.off("data", readHeader);
      client.pause();
      resolver?.cancel();
      upstream?.destroy();
      if (!client.destroyed) refuse(client, reason);
    }

    client.once("close", () => {
      if (phase !== "tunnel") {
        resolver?.cancel();
        upstream?.destroy();
      }
      release();
    });
    client.once("end", () => {
      if (phase === "header") deny("badConnect");
    });

    async function open(name) {
      try {
        resolver = newResolver();
        const address = await resolveDestination(resolver, name, () => phase === "connect" && !client.destroyed);
        if (phase !== "connect" || client.destroyed) return;
        if (!address) {
          deny("blocked");
          return;
        }
        upstream = dial(address);
        upstream.on("error", () => {
          if (phase === "connect") deny("upstream");
          else client.destroy();
        });
        upstream.once("close", () => {
          if (phase === "connect") deny("upstream");
          release();
        });
        upstream.once("connect", () => {
          if (phase !== "connect" || client.destroyed) {
            upstream.destroy();
            return;
          }
          phase = "tunnel";
          clearTimeout(timer);
          timer = setTimeout(() => {
            client.destroy();
            upstream.destroy();
          }, bounds.tunnelMs);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          forward(client, upstream, bounds.tunnelBytes);
        });
      } catch {
        deny("upstream");
      } finally {
        resolver?.cancel();
        resolver = undefined;
      }
    }

    const header = Buffer.alloc(bounds.headerBytes);
    let used = 0;
    function readHeader(chunk) {
      const before = used;
      used += chunk.copy(header, used);
      const end = header.subarray(0, used).indexOf(endOfHeaders, Math.max(0, before - 3));
      if (end < 0) {
        if (used === header.length) deny("headerLimit");
        return;
      }
      client.pause();
      client.off("data", readHeader);
      const [line, ...fields] = header.toString("latin1", 0, end).split("\r\n");
      const match = /^CONNECT ([\x21-\x7e]+) HTTP\/1\.[01]$/u.exec(line);
      if (!match || fields.some((field) =>
        !headerLine.test(field) || /^(?:content-length|transfer-encoding):/iu.test(field),
      )) {
        deny("badConnect");
        return;
      }
      const name = connectHostname(policy, match[1]);
      if (!name) {
        deny(name === null ? "blocked" : "badConnect");
        return;
      }
      const consumed = end + endOfHeaders.length - before;
      if (chunk.length > consumed) client.unshift(chunk.subarray(consumed));
      phase = "connect";
      clearTimeout(timer);
      timer = setTimeout(() => deny("timeout"), bounds.connectMs);
      void open(name);
    }
    client.on("data", readHeader);
    client.resume();
  });
}

if (import.meta.main) {
  const [policy, path] = process.argv.slice(2);
  const check = policy === "--check";
  try {
    if (check) {
      await checkProxyReady(path);
    } else {
      process.umask(0o177);
      const proxy = await startEgressProxy(path, policy);
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void proxy.close());
    }
  } catch {
    process.stderr.write(JSON.stringify({
      code: check ? "EVE_DOCKER_SANDBOX_EGRESS_PROXY_NOT_READY" : "EVE_DOCKER_SANDBOX_EGRESS_PROXY_START",
      remediation: check
        ? "Check that the proxy is running on the exact owned IPC volume and retry the Unix probe."
        : "Check the HTTPS policy and start the proxy with a fresh, owned IPC volume.",
    }) + "\n");
    process.exitCode = 1;
  }
}

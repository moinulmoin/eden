import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

import { Broker } from "./broker-core.mjs";
import { Docker } from "./engine.mjs";
import { Ledger } from "./ledger.mjs";
import {
  ADMIN, ADMIN_OPS, BROKER_PORT, CONFIG, HASH, LEDGER, TOKEN, bodyLimit, isOperation, largeOperation, matches,
  parseJson, readBytes, requireThat, safeError, validateConfig, validateRequest,
} from "./protocol.mjs";

function json(res, status, value) {
  if (res.destroyed) return;
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

function fail(res, error, booting = false) {
  const failure = safeError(error);
  if (res.headersSent) {
    if (!res.destroyed) res.end(`${JSON.stringify({ type: "error", error: failure.wire })}\n`);
  } else {
    if (!res.destroyed) res.setHeader("Connection", "close");
    if (!res.destroyed && booting && failure.kind === "FENCED") res.setHeader("Retry-After", "3");
    json(res, failure.status, { error: failure.wire });
  }
}

async function jsonBody(req, max, ready) {
  requireThat(req.headers["content-type"] === "application/json");
  requireThat(req.headers["content-length"] === undefined || Number(req.headers["content-length"]) <= max, "LIMIT");
  ready?.();
  return parseJson(await readBytes(req, max));
}

function requestHandler(broker, token) {
  const expected = Buffer.from(`Bearer ${token}`);
  let requests = 0;
  let large = 0;
  return async (req, res) => {
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });
    let op;
    try {
      const header = Buffer.from(req.headers.authorization ?? "");
      requireThat(header.length === expected.length && timingSafeEqual(header, expected), "UNAUTHORIZED");
      const route = /^\/v1\/([a-zA-Z]+)$/u.exec(req.url)?.[1];
      requireThat(req.method === "POST" && isOperation(route));
      requireThat(requests < 32 && (!largeOperation(route) || large < 2), "BUSY");
      op = route;
      requests++;
      if (largeOperation(op)) large++;
      const body = validateRequest(op, await jsonBody(req, bodyLimit(op), () => {
        if (req.headers.expect === "100-continue") res.writeContinue();
      }));
      requireThat(!abort.signal.aborted, "IO");
      if (op === "spawn") {
        const result = await broker.spawn(body, abort.signal, async (event, signal) => {
          signal.throwIfAborted();
          if (!res.headersSent) {
            res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
          }
          if (!res.write(`${JSON.stringify(event)}\n`)) await once(res, "drain", { signal });
        });
        if (result instanceof Error) throw result;
        requireThat(res.headersSent, "INDETERMINATE");
        if (!res.destroyed) res.end(`${JSON.stringify({ type: "exit", ...result })}\n`);
      } else {
        const payload = op === "input" ? await broker.input(body, abort.signal) :
          await broker.execute(op, body, abort.signal);
        json(res, 200, payload);
      }
    } catch (error) {
      fail(res, error, broker.bootPending);
    } finally {
      if (op) {
        requests--;
        if (largeOperation(op)) large--;
      }
    }
  };
}

export async function serve(configuration, token, options = {}) {
  const config = validateConfig(configuration);
  requireThat(matches(token, HASH), "POLICY");
  const ledger = await Ledger.open(options.ledgerPath ?? LEDGER, config);
  const broker = new Broker(config, ledger, new Docker(config, options), options);
  const adminPath = options.adminPath ?? ADMIN;
  await mkdir(dirname(adminPath), { recursive: true, mode: 0o700 });
  const old = await lstat(adminPath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (old) {
    requireThat(old.isSocket(), "INDETERMINATE");
    await unlink(adminPath);
  }
  const httpOptions = { headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1000 };
  const admin = createServer(httpOptions, async (req, res) => {
    try {
      const op = req.url?.slice(1);
      requireThat(req.method === "POST" && ADMIN_OPS.has(op));
      const data = op === "canaries" ? await jsonBody(req, 8192) : undefined;
      const payload = op === "status" ? broker.status() : op === "drain" ? await broker.drain() :
        await broker.serial(() => broker.admin(op, data));
      json(res, 200, payload);
    } catch (error) {
      fail(res, error);
    }
  });
  const handler = requestHandler(broker, token);
  const server = createServer(httpOptions, handler);
  server.on("checkContinue", handler);
  try {
    admin.listen(adminPath);
    await once(admin, "listening");
    await chmod(adminPath, 0o600);
    server.listen(options.port ?? BROKER_PORT, options.host ?? "0.0.0.0");
    await once(server, "listening");
  } catch (error) {
    admin.close();
    server.close();
    throw error;
  }
  const booting = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await broker.serial(() => broker.boot());
      } catch (error) {
        const stop = await broker.serial(async () => {
          if (!broker.bootPending) return true;
          await broker.quarantine();
          broker.bootPending = attempt < (options.bootAttempts ?? 12) && !broker.ledger.closed && !broker.ledger.failed &&
            safeError(error).kind !== "OWNERSHIP";
          return !broker.bootPending;
        });
        if (stop) return;
        await new Promise((resolve) => setTimeout(resolve, options.bootRetryMs ?? 5000).unref());
      }
    }
  })();
  let sweeping = false;
  const sweep = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    void broker.serial(async () => {
      try {
        await broker.sweep();
      } catch (error) {
        if (safeError(error).kind !== "DISK") await broker.quarantine();
      }
    }).finally(() => { sweeping = false; });
  }, options.sweepMs ?? 15_000).unref();
  let closing;
  return {
    port: server.address().port,
    booting,
    close: () => {
      if (closing) return closing;
      clearInterval(sweep);
      broker.cancelRelays();
      const writes = ledger.close();
      for (const command of broker.active.values()) command.controller.abort();
      closing = Promise.all([writes, ...[admin, server].map((listener) => new Promise((resolve) => {
        listener.close(resolve);
        listener.closeAllConnections();
      }))]);
      return closing;
    },
  };
}

export async function runBroker(options = {}) {
  const stopping = new AbortController();
  process.on("SIGTERM", () => {
    if (stopping.signal.aborted) return;
    setTimeout(() => process.exit(1), 7500).unref();
    stopping.abort();
  });
  try {
    process.umask(0o077);
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    requireThat(mounts.split("\n").some((line) => line.split(" ")[4] === LEDGER), "OWNERSHIP");
    if (stopping.signal.aborted) return;
    const service = await serve(parseJson(Buffer.from(process.env[CONFIG] ?? "")), process.env[TOKEN], options);
    if (!stopping.signal.aborted) await once(stopping.signal, "abort");
    await service.close();
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: safeError(error).wire })}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runBroker();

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
  ADMIN, BROKER_PORT, CONFIG, HASH, LEDGER, TOKEN, bodyLimit, isOperation, largeOperation, matches,
  parseJson, readBytes, requireThat, safeError, validateConfig, validateRequest,
} from "./protocol.mjs";

const localOps = new Set(["status", "reconcile", "canaries", "admit", "fence", "drain"]);

function json(res, status, value) {
  if (res.destroyed) return;
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

function fail(res, error) {
  const failure = safeError(error);
  if (res.headersSent) {
    if (!res.destroyed) res.end(`${JSON.stringify({ type: "error", error: failure.wire })}\n`);
  } else {
    if (!res.destroyed) res.setHeader("Connection", "close");
    json(res, failure.status, { error: failure.wire });
  }
}

async function jsonBody(req, max) {
  requireThat(req.headers["content-type"] === "application/json");
  requireThat(req.headers["content-length"] === undefined || Number(req.headers["content-length"]) <= max, "LIMIT");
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
      if (req.headers.expect === "100-continue") res.writeContinue();
      const body = validateRequest(op, await jsonBody(req, bodyLimit(op)));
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
          await broker.serial(() => broker.execute(op, body));
        json(res, 200, payload);
      }
    } catch (error) {
      fail(res, error);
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
      requireThat(req.method === "POST" && localOps.has(op));
      const data = op === "canaries" ? await jsonBody(req, 8192) : undefined;
      json(res, 200, await broker.serial(() => broker.admin(op, data)));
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
  let sweeping = false;
  const sweep = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    void broker.serial(async () => {
      try {
        await broker.sweep();
      } catch (error) {
        if (safeError(error).kind !== "DISK") {
          broker.reconciled = false;
          await ledger.admission("fenced").catch(() => {});
        }
      }
    }).finally(() => { sweeping = false; });
  }, options.sweepMs ?? 15_000).unref();
  return {
    port: server.address().port,
    close: async () => {
      clearInterval(sweep);
      await Promise.all([admin, server].map((listener) => new Promise((resolve) => {
        listener.close(resolve);
        listener.closeAllConnections();
      })));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.umask(0o077);
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    requireThat(mounts.split("\n").some((line) => line.split(" ")[4] === LEDGER), "OWNERSHIP");
    await serve(parseJson(Buffer.from(process.env[CONFIG] ?? "")), process.env[TOKEN]);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: safeError(error).wire })}\n`);
    process.exitCode = 1;
  }
}

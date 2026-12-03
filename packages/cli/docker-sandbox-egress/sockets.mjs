import { Buffer } from "node:buffer";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { isAbsolute } from "node:path";

export const proxySocketPath = "/run/eden-proxy/proxy.sock";

export function checkSocketPath(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") ||
      Buffer.byteLength(path) > 103) {
    throw new Error("Invalid Unix socket path");
  }
}

export async function checkProxyReady(path) {
  checkSocketPath(path);
  const socket = createConnection({ path, signal: globalThis.AbortSignal.timeout(1000) });
  try {
    socket.end("OPTIONS * HTTP/1.0\r\n\r\n");
    let response = "";
    for await (const chunk of socket) {
      if (response.length + chunk.length > 1024) throw new Error("Invalid proxy readiness response");
      response += chunk.toString("latin1");
    }
    const body = response.indexOf("\r\n\r\n");
    if (body < 0 || !response.startsWith("HTTP/1.1 400 Bad Request\r\n") ||
        JSON.parse(response.slice(body + 4))?.code !== "EVE_DOCKER_SANDBOX_EGRESS_BAD_CONNECT") {
      throw new Error("Invalid proxy readiness response");
    }
  } finally {
    socket.destroy();
  }
}

export async function listen(options, maxConnections, onConnection) {
  const sockets = new Set();
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    onConnection(socket);
  });
  server.maxConnections = maxConnections;
  const ready = once(server, "listening");
  server.listen({ ...options, backlog: maxConnections });
  await ready;
  return {
    address: server.address(),
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

export function forward(left, right, remaining = Infinity) {
  for (const [source, destination] of [[left, right], [right, left]]) {
    source.once("close", () => {
      if (!source.readableEnded || !source.writableFinished) destination.destroy();
    });
    if (source.readableEnded) destination.end();
    else source.once("end", () => destination.end());
    source.on("data", (chunk) => {
      remaining -= chunk.length;
      if (remaining < 0) {
        left.destroy();
        right.destroy();
        return;
      }
      if (!destination.write(chunk)) source.pause();
    });
    destination.on("drain", () => source.resume());
  }
  left.resume();
  right.resume();
}

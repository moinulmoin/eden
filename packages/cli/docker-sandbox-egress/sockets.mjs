import { Buffer } from "node:buffer";
import { once } from "node:events";
import { createServer } from "node:net";
import { isAbsolute } from "node:path";

export function checkSocketPath(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") ||
      Buffer.byteLength(path) > 103) {
    throw new Error("Invalid Unix socket path");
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

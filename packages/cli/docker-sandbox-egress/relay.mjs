import { createConnection } from "node:net";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { checkProxyReady, forward, listen, proxySocketPath } from "./sockets.mjs";

export async function startEgressRelay(socketPath, port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid relay port");
  await checkProxyReady(socketPath);
  return listen({ host: "127.0.0.1", port }, 32, (client) => {
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    const timer = setTimeout(() => {
      client.destroy();
      socket.destroy();
    }, 135_000);
    let connected = false;
    client.once("close", () => {
      if (!connected) socket.destroy();
    });
    socket.once("close", () => {
      clearTimeout(timer);
      if (!connected) client.destroy();
    });
    socket.on("error", () => {
      client.destroy();
      socket.destroy();
    });
    socket.once("connect", () => {
      if (client.destroyed) {
        socket.destroy();
        return;
      }
      connected = true;
      forward(client, socket);
    });
  });
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2) throw new Error("The worker relay takes no arguments");
    const relay = await startEgressRelay(proxySocketPath, 17801);
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void relay.close());
    process.stdout.write("ready\n");
  } catch {
    process.stderr.write(JSON.stringify({
      code: "EVE_DOCKER_SANDBOX_EGRESS_RELAY_START",
      remediation: "Verify the live proxy socket and free the worker's loopback relay port.",
    }) + "\n");
    process.exitCode = 1;
  }
}

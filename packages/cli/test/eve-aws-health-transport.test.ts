import { once } from "node:events";
import { createServer } from "node:https";
import { type AddressInfo, Socket, type TcpSocketConnectOpts } from "node:net";
import tls from "node:tls";
import { expect, test, vi } from "vitest";

import { awsServingTransport } from "../src/eve-aws-serving.js";
import { selfSigned } from "./fixtures/aws-cli.js";

test("serves SNI and Host from the configured hostname and requires a trusted TLS name and HTTP 200", async ({ onTestFinished }) => {
  const hostname = "eve.example.test";
  const wrongHostname = "other.example.test";
  const endpoint = "127.0.0.1";
  const trusted = selfSigned(hostname, 1);
  const serverNames: string[] = [];
  const requests: Array<{ method: string | undefined; path: string | undefined; host: string | undefined }> = [];
  const ready = JSON.stringify({ ok: true, status: "ready", workflowId: "test-workflow" });
  let status = 200;
  const server = createServer({
    ...trusted,
    SNICallback(name, done) {
      serverNames.push(name);
      done(null);
    },
  }, (request, response) => {
    requests.push({ method: request.method, path: request.url, host: request.headers.host });
    const reply = request.url === "/ready" ? 200 : status;
    if (reply === 302) response.setHeader("Location", "/ready");
    response.writeHead(reply, { "Content-Type": "application/json" }).end(ready);
  });
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    await server[Symbol.asyncDispose]();
  });
  const listening = once(server, "listening");
  server.listen(0, endpoint);
  await listening;
  const { port } = server.address() as AddressInfo;

  const { setDefaultCACertificates } = tls as typeof tls & { setDefaultCACertificates(certificates: string[]): void };
  const originalCAs = tls.getCACertificates();
  setDefaultCACertificates([trusted.cert]);
  onTestFinished(() => setDefaultCACertificates(originalCAs));

  const connect = Socket.prototype.connect;
  const route = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args: unknown[]) {
    const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as TcpSocketConnectOpts | undefined;
    if (options?.host !== endpoint || options.port !== 443) throw new Error("Expected the loopback HTTPS destination.");
    options.port = port;
    return Reflect.apply(connect, this, args);
  });
  onTestFinished(() => { route.mockRestore(); });

  const { healthy } = awsServingTransport();
  for (const code of [200, 302, 500]) {
    status = code;
    await expect(healthy(endpoint, hostname), `HTTP ${code}`).resolves.toBe(code === 200);
  }

  status = 200;
  await expect(healthy(endpoint, wrongHostname), "trusted certificate for the wrong name").resolves.toBe(false);
  server.setSecureContext(selfSigned(hostname, 2));
  await expect(healthy(endpoint, hostname), "untrusted certificate for the right name").resolves.toBe(false);

  expect(serverNames).toEqual([hostname, hostname, hostname, wrongHostname, hostname]);
  expect(requests).toEqual(Array.from({ length: 3 }, () => ({ method: "GET", path: "/eve/v1/health", host: hostname })));
});

import { BlockList, createServer, isIP } from "node:net";

const address = process.env.EDEN_SANDBOX_WITNESS_ADDRESS;
const nonce = process.env.EDEN_SANDBOX_WITNESS_NONCE;
const expected = Buffer.from("EDEN_SANDBOX_CANARY\n");
process.stdout.write = () => true;
process.stderr.write = () => true;
const wildcard = new BlockList();
wildcard.addAddress("0.0.0.0");
wildcard.addAddress("::", "ipv6");

if (typeof address !== "string" || isIP(address) === 0 || address.includes("%") ||
  wildcard.check(address, isIP(address) === 6 ? "ipv6" : "ipv4") ||
  typeof nonce !== "string" || !/^[0-9a-f]{64}$/u.test(nonce)) process.exit(1);

const sockets = new Set();
const server = createServer((socket) => {
  if (sockets.size >= 8) { socket.destroy(); return; }
  sockets.add(socket);
  let received = Buffer.alloc(0);
  let answered = false;
  socket.setTimeout(2000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.on("close", () => sockets.delete(socket));
  socket.on("data", (part) => {
    if (answered) { socket.destroy(); return; }
    received = Buffer.concat([received, part]);
    if (received.length > expected.length || !expected.subarray(0, received.length).equals(received)) { socket.destroy(); return; }
    if (received.length === expected.length) {
      answered = true;
      socket.end(nonce);
    }
  });
});
server.on("error", () => process.exit(1));
server.listen({ host: address, port: 37817, ipv6Only: true });
setTimeout(() => {
  for (const socket of sockets) socket.destroy();
  server.close(() => process.exit(0));
}, 660_000);

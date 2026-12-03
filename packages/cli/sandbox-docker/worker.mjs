import { connect, createServer } from "node:net";

import { IPC, RELAY_PORT } from "./protocol.mjs";

const relay = createServer((client) => {
  const upstream = connect(`${IPC}/proxy.sock`);
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", close).on("close", close);
  upstream.on("error", close).on("close", close);
  client.pipe(upstream).pipe(client);
});
relay.maxConnections = 32;
relay.listen(RELAY_PORT, "127.0.0.1");

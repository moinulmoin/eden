// Egress guard, preloaded with --import by run.sh. The emulator answers with loopback addresses where
// AWS answers with public hostnames, and an SDK can be pointed at a hostname taken from a response.
// Any connection or name lookup that leaves loopback throws, is recorded, and fails the run.
import dns from "node:dns";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

export const violations = [];

const loopback = (host) => {
  const value = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "0.0.0.0" || value === "::" || value === "::1" ||
    /^127\./u.test(value) || /^::ffff:127\./u.test(value);
};

const deny = (where, host, port) => {
  violations.push({ where, target: `${host}:${port ?? ""}`, stack: new Error("egress").stack?.split("\n").slice(2, 8).join("\n") });
  const error = new Error(`EDEN_AWS_EMULATOR_EGRESS_BLOCKED ${where} tried ${host}:${port ?? ""}`);
  error.code = "EDEN_AWS_EMULATOR_EGRESS_BLOCKED";
  throw error;
};

const lookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, ...rest) {
  if (typeof hostname !== "string" || !loopback(hostname)) deny("dns.lookup", hostname);
  return lookup.call(this, hostname, ...rest);
};
const promisedLookup = dns.promises.lookup;
dns.promises.lookup = async function guardedPromiseLookup(hostname, ...rest) {
  if (typeof hostname !== "string" || !loopback(hostname)) deny("dns.promises.lookup", hostname);
  return promisedLookup.call(this, hostname, ...rest);
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const [first] = args;
  const options = Array.isArray(first) ? first[0] : first;
  if (options !== null && typeof options === "object" && options.path === undefined) {
    const host = options.host ?? "localhost";
    if (typeof host !== "string" || !loopback(host)) deny("net.connect", host, options.port);
  } else if (typeof options === "number") {
    const host = typeof args[1] === "string" ? args[1] : "localhost";
    if (!loopback(host)) deny("net.connect", host, options);
  }
  return connect.apply(this, args);
};
syncBuiltinESMExports();

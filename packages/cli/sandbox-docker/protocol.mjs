import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";

export const ROOT = "/workspace";
export const HOME = `${ROOT}/.home`;
export const LEDGER = "/var/lib/eden-sandbox";
export const ADMIN = "/tmp/eden-broker/admin.sock";
export const IPC = "/run/eden-proxy";
export const RELAY_PORT = 17801;
export const RELAY_RESULT = `${tmpdir()}/.eden-relay-result`;
export const RELAY_START_MS = 65_000;
export const BROKER_PORT = 17800;
export const PROGRAM = "/opt/eden-sandbox";
export const NODE = "/usr/local/bin/node";
export const DOCKER_SOCKET = "/var/run/docker.sock";
export const TOKEN = "EDEN_SANDBOX_BROKER_TOKEN";
export const CONFIG = "EDEN_SANDBOX_BROKER_CONFIG";
export const CALL_ENV = "EDEN_SANDBOX_EXEC_ENV";

export const MiB = 1024 * 1024;
export const BODY_LIMIT = 48 * MiB;
export const TRANSFER_LIMIT = 32 * MiB;
export const OUTPUT_LIMIT = MiB;
export const INPUT_LIMIT = 64 * 1024;
export const FILE_LIMIT = 1024;
export const WORKER_LIMIT = 4;
export const SESSION_LIMIT = 64;
export const CANARY_LIMIT = 2;
export const IDLE_MS = 5 * 60_000;
export const COMMAND_MS = 10 * 60_000;
export const FILE_MS = 60_000;
export const ADMIN_OPS = new Set(["status", "reconcile", "canaries", "admit", "fence", "drain", "disk", "promotion"]);
export const IDENTITY_FIELDS = ["version", "engineId", "projectId", "environment", "name", "instance", "egress"];

export const hash = (value) => createHash("sha256").update(value).digest("hex");
export const nonce = () => randomBytes(16).toString("hex");
export const NONCE = /^[a-f0-9]{32}$/u;
export const HASH = /^[a-f0-9]{64}$/u;
export const IMAGE = /^sha256:[a-f0-9]{64}$/u;
const EGRESS = new Set(["none", "registries", "public"]);

const errors = {
  UNAUTHORIZED: [401, "Sandbox authentication failed.", "Restore the matching Eve and broker generation."],
  POLICY: [400, "The request does not match the sandbox protocol or policy.", "Restore the supported sandbox module, protocol and egress policy."],
  GONE: [404, "The requested sandbox birth or process is gone.", "Start a new Eve session."],
  BUSY: [409, "A sandbox operation is already active.", "Retry after the active sandbox operation finishes."],
  LIMIT: [413, "A sandbox limit was reached.", "Reduce sandbox work or transfer size, or end unused sessions."],
  TIMEOUT: [408, "The sandbox command reached its deadline.", "Shorten the command and run it again explicitly."],
  IO: [422, "The sandbox could not complete the operation.", "Check the sandbox path, permissions and worker status."],
  DISK: [507, "The Docker storage reserve was reached.", "Free storage on the Docker engine."],
  FENCED: [503, "The broker is not admitting this request.", "Reconcile the broker and restore admission from the Docker operator."],
  OWNERSHIP: [409, "The broker could not prove exact sandbox ownership.", "Check the Docker objects against the ledger receipts before retrying."],
  INCOMPLETE: [409, "The sandbox ledger has a contained, incomplete workspace.", "Destroy the sandbox target using the exact Docker receipts before retrying."],
  INDETERMINATE: [503, "The outcome could not be proved from Docker and the ledger.", "Inspect the Docker engine and ledger; reconcile before retrying."],
};

export class SandboxError extends Error {
  constructor(kind, detail) {
    const [status, defaultMessage, remediation] = errors[kind] ?? errors.INDETERMINATE;
    const message = detail ?? defaultMessage;
    super(message);
    this.kind = kind;
    this.status = status;
    this.wire = { code: `EVE_DOCKER_SANDBOX_${kind}`, message, remediation };
  }
}

export function requireThat(value, kind = "POLICY", detail) {
  if (!value) throw new SandboxError(kind, detail);
}

export const safeError = (error) => error instanceof SandboxError ? error : new SandboxError("INDETERMINATE");
export const matches = (value, regex) => typeof value === "string" && regex.test(value);
export const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export const fields = (value, keys) =>
  record(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const utf8 = (value) => typeof value === "string" && value.isWellFormed();
function clean(value) {
  if (!utf8(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}
const canonicalParts = (path) => path.length > 0 && !path.includes("\\") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255);

export const sessionId = (value) => clean(value) && value.length > 0 && Buffer.byteLength(value) <= 1024;
export const sessionHash = (instance, session) => hash(JSON.stringify([instance, "eden-docker", session]));
export const stateOf = (birth) => ({ version: 1, handle: birth });
const state = (value) => fields(value, ["version", "handle"]) && value.version === 1 && matches(value.handle, NONCE);
export const absolutePath = (path) => clean(path) && Buffer.byteLength(path) <= 1024 &&
  (path === ROOT || (path.startsWith(`${ROOT}/`) && canonicalParts(path.slice(ROOT.length + 1))));

export function identityOf(value) {
  return Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, value[field]]));
}

export function validateIdentity(value, kind = "POLICY") {
  requireThat(fields(value, IDENTITY_FIELDS) && value.version === 1 && matches(value.engineId, /^[a-zA-Z0-9:_-]{8,128}$/u) &&
    matches(value.projectId, HASH) && ["preview", "production"].includes(value.environment) &&
    matches(value.name, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u) && matches(value.instance, NONCE) &&
    EGRESS.has(value.egress), kind);
  return value;
}

export function validateConfig(value) {
  requireThat(fields(value, [...IDENTITY_FIELDS, "workerImageId", "proxyIpc"]) && matches(value.workerImageId, IMAGE) &&
    (value.egress === "none" ? value.proxyIpc === null :
      fields(value.proxyIpc, ["birth"]) && matches(value.proxyIpc.birth, NONCE)));
  validateIdentity(identityOf(value));
  return value;
}

export function base64(value, limit) {
  requireThat(typeof value === "string");
  requireThat(value.length <= Math.ceil(limit / 3) * 4, "LIMIT");
  const bytes = Buffer.from(value, "base64");
  requireThat(bytes.length <= limit, "LIMIT");
  requireThat(bytes.toString("base64") === value);
  return bytes;
}

export function readTemplate(value, egress) {
  requireThat(fields(value, ["provider", "version", "templateKey", "egress", "seeds"]) &&
    value.provider === "eden-docker" && value.version === 1 && matches(value.templateKey, HASH) &&
    value.egress === egress && Array.isArray(value.seeds));
  requireThat(value.seeds.length <= FILE_LIMIT, "LIMIT");
  const paths = new Set();
  let remaining = TRANSFER_LIMIT;
  const files = value.seeds.map((seed) => {
    requireThat(fields(seed, ["root", "path", "size", "sha256", "data"]) && clean(seed.path) &&
      canonicalParts(seed.path) && Number.isSafeInteger(seed.size) && seed.size >= 0 && matches(seed.sha256, HASH));
    requireThat(seed.root === "skills" ||
      (seed.root === "workspace" && seed.path !== ".home" && !seed.path.startsWith(".home/")));
    const path = seed.root === "skills" ? `${HOME}/.agents/skills/${seed.path}` : `${ROOT}/${seed.path}`;
    requireThat(absolutePath(path) && !paths.has(path));
    const bytes = base64(seed.data, remaining);
    remaining -= bytes.length;
    requireThat(seed.size === bytes.length && seed.sha256 === hash(bytes));
    paths.add(path);
    return { path, data: seed.data };
  });
  for (const path of paths) {
    for (let i = path.lastIndexOf("/"); i > ROOT.length; i = path.lastIndexOf("/", i - 1)) {
      requireThat(!paths.has(path.slice(0, i)));
    }
  }
  return files;
}

const requests = {
  start: ["session", "template"],
  resume: ["session", "state"],
  spawn: ["session", "state", "command", "cwd", "env", "stdin"],
  input: ["session", "state", "process", "data", "eof"],
  kill: ["session", "state", "process"],
  readFile: ["session", "state", "path"],
  writeFiles: ["session", "state", "files"],
  removePath: ["session", "state", "path", "force", "recursive"],
  stop: ["session", "state"],
  idle: ["session", "state"],
  end: ["session", "state"],
};

export const isOperation = (name) => Object.hasOwn(requests, name);
export const largeOperation = (op) => op === "start" || op === "writeFiles";
export const bodyLimit = (op) => largeOperation(op) ? BODY_LIMIT :
  op === "spawn" ? 640 * 1024 : op === "input" ? 96 * 1024 : 8 * 1024;

export function validateRequest(op, value) {
  requireThat(isOperation(op) && fields(value, requests[op]) && sessionId(value.session));
  if (op !== "start") requireThat(state(value.state) || (["idle", "end"].includes(op) && value.state === null));
  if (op === "spawn") {
    requireThat(utf8(value.command) && !value.command.includes("\0") && absolutePath(value.cwd) &&
      record(value.env) && typeof value.stdin === "boolean");
    const env = Object.entries(value.env);
    requireThat(Buffer.byteLength(value.command) <= INPUT_LIMIT && env.length <= 128, "LIMIT");
    requireThat(env.every(([key, val]) =>
      matches(key, /^[a-zA-Z_][a-zA-Z0-9_]*$/u) && utf8(val) && !val.includes("\0")));
    requireThat(env.reduce((sum, [key, val]) => sum + Buffer.byteLength(key) + Buffer.byteLength(val), 0) <= 32 * 1024, "LIMIT");
  }
  if (op === "input" || op === "kill") requireThat(matches(value.process, NONCE));
  if (op === "input") {
    requireThat(typeof value.eof === "boolean" && (!value.eof || value.data === ""));
    return { ...value, data: base64(value.data, INPUT_LIMIT) };
  }
  if (op === "readFile" || op === "removePath") requireThat(absolutePath(value.path));
  if (op === "removePath") {
    requireThat(value.path !== ROOT && typeof value.force === "boolean" && typeof value.recursive === "boolean");
  }
  if (op === "writeFiles") {
    requireThat(Array.isArray(value.files));
    requireThat(value.files.length <= FILE_LIMIT, "LIMIT");
    let remaining = TRANSFER_LIMIT;
    for (const file of value.files) {
      requireThat(fields(file, ["path", "data"]) && absolutePath(file.path) && file.path !== ROOT);
      remaining -= base64(file.data, remaining).length;
    }
  }
  return value;
}

export async function readBytes(stream, limit, kind = "LIMIT") {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    requireThat(size <= limit, kind);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function parseJson(bytes, kind = "POLICY") {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new SandboxError(kind);
  }
}

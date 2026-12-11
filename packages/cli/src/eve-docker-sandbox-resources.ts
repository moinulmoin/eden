import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

import { DOCKER_IMAGE_ID, DOCKER_OBJECT_ID, dockerFailure, type DockerEngine } from "./eve-docker-engine.js";
import { runSandboxDockerCli, validateSandboxSessionRow, type SandboxSessionRow } from "./eve-docker-sandbox-exec.js";
import { EVE_SERVICE_STOP_TIMEOUT_SECONDS } from "./eve-docker-resources.js";
import { dockerLabels, dockerReservationName, dockerResourceNames, dockerTargetKey, type DockerIdentity } from "./eve-docker-state.js";

export type SandboxRole = "app" | "control" | "ledger" | "broker" | "egress" | "proxy" | "proxy-ipc" | "service" | "helper" | "reservation";
export type SandboxEgress = "none" | "registries" | "public";
export type SandboxPlatform = "linux/amd64" | "linux/arm64";
export type SandboxRestart = "no" | "unless-stopped";

export interface SandboxIdentity {
  readonly engineId: string;
  readonly identity: DockerIdentity;
}

interface SandboxSpecBase extends SandboxIdentity {
  readonly version: 1;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface SandboxNetworkSpec extends SandboxSpecBase {
  readonly kind: "network";
  readonly role: "app" | "control" | "egress";
  readonly birth: string | null;
}

export interface SandboxVolumeSpec extends SandboxSpecBase {
  readonly kind: "volume";
  readonly role: "ledger" | "proxy-ipc" | "helper";
  readonly birth: string;
  readonly probeNonce: string | null;
}

export interface SandboxNetworkAttachment {
  readonly role: "app" | "control" | "egress";
  readonly name: string;
  readonly id: string;
  readonly aliases: readonly string[];
}

export interface SandboxVolumeMount {
  readonly role: "ledger" | "proxy-ipc" | "helper";
  readonly name: string;
  readonly birth: string;
  readonly destination: "/var/lib/eden-sandbox" | "/run/eden-proxy";
  readonly readOnly: boolean;
  readonly noCopy: boolean;
}

export interface SandboxLedgerIdentity extends DockerIdentity {
  readonly version: 1;
  readonly engineId: string;
  readonly egress: SandboxEgress;
}

export interface SandboxBrokerConfig extends SandboxLedgerIdentity {
  readonly workerImageId: string;
  readonly proxyIpc: { readonly birth: string } | null;
}

interface SandboxContainerBase extends SandboxSpecBase {
  readonly kind: "container";
  readonly release: string;
  readonly imageId: string;
  readonly platform: SandboxPlatform;
  readonly imageEnvNames: readonly string[];
  readonly envNames: readonly string[];
  readonly networks: readonly SandboxNetworkAttachment[];
  readonly mounts: readonly SandboxVolumeMount[];
}

export type SandboxContainerSpec = SandboxContainerBase & (
  | { readonly role: "service"; readonly generationId: string; readonly databaseFingerprint: string; readonly port: number }
  | { readonly role: "broker"; readonly brokerConfig: SandboxBrokerConfig }
  | { readonly role: "proxy"; readonly egress: "registries" | "public" }
  | { readonly role: "helper"; readonly probeNonce: string; readonly operation: "inventory" | "disk" | "empty" | "gateway" }
  | { readonly role: "reservation"; readonly reservationNonce: string }
);

export type SandboxResourceSpec = SandboxNetworkSpec | SandboxVolumeSpec | SandboxContainerSpec;

export interface SandboxContainerState {
  readonly running: boolean;
  readonly restart: SandboxRestart;
  readonly networkIds: readonly string[];
}

export type SandboxResourceReceipt = {
  readonly version: 1;
  readonly spec: SandboxResourceSpec;
  readonly specDigest: string;
  readonly id: string;
  readonly state: SandboxContainerState | null;
};

export interface SandboxImageSpec extends SandboxSpecBase {
  readonly kind: "image";
  readonly role: "worker-image" | "broker-image" | "proxy-image";
  readonly release: string;
  readonly platform: SandboxPlatform;
  readonly nodePin: string;
  readonly sourceContextDigest: string;
}

export interface SandboxImageReceipt {
  readonly version: 1;
  readonly spec: SandboxImageSpec;
  readonly specDigest: string;
  readonly id: string;
  readonly os: "linux";
  readonly architecture: "amd64" | "arm64";
  readonly envNames: readonly string[];
}

export interface SandboxConsumer {
  readonly id: string;
  readonly name: string;
  readonly running: boolean;
}

export interface SandboxInventory {
  readonly containers: readonly string[];
  readonly networks: readonly string[];
  readonly volumes: readonly string[];
}

export interface SandboxResourceOperations {
  create(spec: SandboxResourceSpec, values?: Readonly<Record<string, string>>): Promise<SandboxResourceReceipt>;
  inspect(receipt: SandboxResourceReceipt): Promise<SandboxResourceReceipt | undefined>;
  stop(receipt: SandboxResourceReceipt): Promise<SandboxResourceReceipt>;
  setRestart(receipt: SandboxResourceReceipt, restart: SandboxRestart): Promise<SandboxResourceReceipt>;
  start(receipt: SandboxResourceReceipt): Promise<SandboxResourceReceipt>;
  connect(receipt: SandboxResourceReceipt, networkId: string): Promise<SandboxResourceReceipt>;
  remove(receipt: SandboxResourceReceipt): Promise<void>;
  consumers(receipt: SandboxResourceReceipt): Promise<readonly SandboxConsumer[]>;
  inventory(identity: DockerIdentity): Promise<SandboxInventory>;
}

export type SandboxEngine = DockerEngine;

export const SANDBOX_NODE_PIN = "node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f";
export const SANDBOX_BROKER_ALIAS = "eden-sandbox-broker";
export const SANDBOX_LEDGER = "/var/lib/eden-sandbox";
export const SANDBOX_IPC = "/run/eden-proxy";
const EMPTY_LEDGER = "const{lstat,readdir}=require('node:fs/promises');(async()=>{const p='/var/lib/eden-sandbox',a=await lstat(p,{bigint:true});if(!a.isDirectory()||(await readdir(p)).length!==0)throw 0;const b=await lstat(p,{bigint:true});if(!b.isDirectory()||a.dev!==b.dev||a.ino!==b.ino||a.size!==b.size||a.mtimeNs!==b.mtimeNs||a.ctimeNs!==b.ctimeNs)throw 0;process.stdout.write(JSON.stringify({version:1,empty:true})+String.fromCharCode(10))})().catch(()=>{process.exitCode=1})";
export const SANDBOX_PROXY_ENV_NAMES = ["ALL_PROXY", "FTP_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "all_proxy", "ftp_proxy", "http_proxy", "https_proxy", "no_proxy"] as const;
const NONCE = /^[a-f0-9]{32}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/u;
const ENGINE_ID = /^[a-zA-Z0-9:_-]{8,128}$/u;
const BASE_ENV_NAMES = ["NODE_VERSION", "PATH", "YARN_VERSION"];
const BROKER_ENTRYPOINT = ["/usr/bin/flock", "--nonblock", "--no-fork", `${SANDBOX_LEDGER}/.writer.lock`, "/usr/local/bin/node", "/opt/eden-sandbox/broker.mjs"];
const SERVICE_ENTRYPOINT = ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"];
const identityKeys = ["projectId", "environment", "name", "instance"];
const baseKeys = ["version", "engineId", "identity", "name", "labels", "kind", "role"];
type ObjectValue = Record<string, unknown>;
const obj = (value: unknown): ObjectValue => typeof value === "object" && value !== null && !Array.isArray(value) ? value as ObjectValue : {};
const exactKeys = (value: unknown, keys: readonly string[]) => {
  const actual = obj(value);
  return Object.keys(actual).length === keys.length && keys.every((key) => Object.hasOwn(actual, key));
};
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const sorted = (values: readonly string[]) => [...new Set(values)].sort();
const same = (a: unknown, b: unknown) => isDeepStrictEqual(a, b);

function refuse(): never {
  throw dockerFailure("EVE_DOCKER_OWNERSHIP_UNPROVEN", "The sandbox resource does not match its exact recorded identity and configuration.");
}

function check(condition: unknown): asserts condition {
  if (!condition) refuse();
}

function validNames(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= 512 && value.every((name) => matches(name, ENV_NAME)) && same(value, sorted(value));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(obj(value)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export function sandboxSpecDigest(spec: SandboxResourceSpec | SandboxImageSpec): string {
  return createHash("sha256").update(canonical(spec)).digest("hex");
}

function validateIdentity(value: unknown): asserts value is DockerIdentity {
  const identity = obj(value);
  check(exactKeys(value, identityKeys) && matches(identity.projectId, HASH) &&
    ["preview", "production"].includes(String(identity.environment)) &&
    matches(identity.name, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u) && matches(identity.instance, NONCE));
}

export function validateSandboxLedgerIdentity(value: unknown): SandboxLedgerIdentity {
  const identity = obj(value);
  check(exactKeys(value, [...identityKeys, "version", "engineId", "egress"]) && identity.version === 1 &&
    matches(identity.engineId, ENGINE_ID) && ["none", "registries", "public"].includes(String(identity.egress)));
  validateIdentity(Object.fromEntries(identityKeys.map((key) => [key, identity[key]])));
  return value as SandboxLedgerIdentity;
}

function labels(identity: DockerIdentity, role: string, extra: Readonly<Record<string, string>> = {}) {
  return { ...dockerLabels(identity, "service"), "dev.eden.role": role, ...extra };
}

function newName(identity: DockerIdentity, role: string, release?: string) {
  return `eden-docker-${role}-${dockerTargetKey(identity.environment, identity.name)}-${identity.instance}${release === undefined ? "" : `-${release}`}`;
}

const probeName = (nonce: string, purpose: string) => `eden-eve-probe-${nonce}-sandbox-${purpose}`;
const probeLabels = (nonce: string, purpose: string) => ({
  "dev.eden.manager": "eden", "dev.eden.schema": "1", "dev.eden.provider": "docker",
  "dev.eden.role": "probe", "dev.eden.probe": nonce, "dev.eden.probe-job": `sandbox-${purpose}`,
});

function expectedName(spec: SandboxResourceSpec | SandboxImageSpec): string {
  if (spec.kind === "image") return newName(spec.identity, spec.role, spec.release);
  if (spec.role === "app") return dockerResourceNames(spec.identity, spec.identity.instance).networkName;
  if (spec.kind === "container" && spec.role === "service") return dockerResourceNames(spec.identity, spec.release).containerName;
  if (spec.kind === "container" && spec.role === "reservation") return dockerReservationName(dockerTargetKey(spec.identity.environment, spec.identity.name));
  if (spec.kind === "container" && spec.role === "helper") return probeName(spec.probeNonce, spec.operation);
  if (spec.kind === "volume" && spec.role === "helper") return probeName(spec.probeNonce!, "disk-volume");
  return newName(spec.identity, spec.role, spec.kind === "container" ? spec.release : undefined);
}

function expectedLabels(spec: SandboxResourceSpec | SandboxImageSpec): Readonly<Record<string, string>> {
  if (spec.kind === "image") return labels(spec.identity, spec.role, { "dev.eden.release": spec.release });
  if (spec.kind === "network" && spec.role === "app") return dockerLabels(spec.identity, "network");
  if (spec.kind === "container") {
    if (spec.role === "service") return {
      ...dockerLabels(spec.identity, "service"), "dev.eden.database": spec.databaseFingerprint,
      "dev.eden.generation": spec.generationId, "dev.eden.release": spec.release,
    };
    if (spec.role === "reservation") return { ...dockerLabels(spec.identity, "reservation"), "dev.eden.reservation": spec.reservationNonce };
    if (spec.role === "helper") return { ...labels(spec.identity, "probe", { "dev.eden.release": spec.release }), ...probeLabels(spec.probeNonce, spec.operation) };
    return labels(spec.identity, spec.role, { "dev.eden.release": spec.release });
  }
  if (spec.role === "helper") return { ...probeLabels(spec.probeNonce!, "disk-volume"), "dev.eden.birth": spec.birth };
  return labels(spec.identity, spec.role, { "dev.eden.birth": spec.birth! });
}

function validateBase(value: unknown, expected?: SandboxIdentity) {
  const spec = obj(value);
  check(spec.version === 1 && matches(spec.engineId, ENGINE_ID));
  validateIdentity(spec.identity);
  if (expected !== undefined) check(spec.engineId === expected.engineId && same(spec.identity, expected.identity));
}

function validateAttachment(value: unknown, identity: DockerIdentity): asserts value is SandboxNetworkAttachment {
  const net = obj(value);
  check(exactKeys(value, ["role", "name", "id", "aliases"]) && ["app", "control", "egress"].includes(String(net.role)) &&
    matches(net.id, DOCKER_OBJECT_ID) && Array.isArray(net.aliases) &&
    (same(net.aliases, []) || (net.role === "control" && same(net.aliases, [SANDBOX_BROKER_ALIAS]))));
  check(net.name === (net.role === "app" ? dockerResourceNames(identity, identity.instance).networkName : newName(identity, net.role as string)));
}

function validateMount(value: unknown, identity: DockerIdentity): asserts value is SandboxVolumeMount {
  const mount = obj(value);
  check(exactKeys(value, ["role", "name", "birth", "destination", "readOnly", "noCopy"]) &&
    ["ledger", "proxy-ipc", "helper"].includes(String(mount.role)) && matches(mount.birth, NONCE) &&
    typeof mount.readOnly === "boolean" && typeof mount.noCopy === "boolean");
  if (mount.role !== "helper") check(mount.name === newName(identity, mount.role as string));
  check(mount.destination === (mount.role === "proxy-ipc" ? SANDBOX_IPC : SANDBOX_LEDGER));
}

export function validateSandboxResourceSpec(value: unknown, expected?: SandboxIdentity): SandboxResourceSpec {
  validateBase(value, expected);
  const spec = obj(value);
  if (spec.kind === "network") {
    check(exactKeys(value, [...baseKeys, "birth"]) && ["app", "control", "egress"].includes(String(spec.role)) &&
      (spec.role === "app" ? spec.birth === null : matches(spec.birth, NONCE)));
  } else if (spec.kind === "volume") {
    check(exactKeys(value, [...baseKeys, "birth", "probeNonce"]) && ["ledger", "proxy-ipc", "helper"].includes(String(spec.role)) &&
      matches(spec.birth, NONCE) && (spec.role === "helper" ? matches(spec.probeNonce, NONCE) : spec.probeNonce === null));
  } else {
    const extraKeys: Record<string, string[]> = {
      service: ["generationId", "databaseFingerprint", "port"], broker: ["brokerConfig"], proxy: ["egress"],
      helper: ["probeNonce", "operation"], reservation: ["reservationNonce"],
    };
    check(spec.kind === "container" && typeof spec.role === "string" && Object.hasOwn(extraKeys, spec.role) &&
      exactKeys(value, [...baseKeys, "release", "imageId", "platform", "imageEnvNames", "envNames", "networks", "mounts", ...extraKeys[spec.role]!]) &&
      matches(spec.release, NONCE) && matches(spec.imageId, DOCKER_IMAGE_ID) && ["linux/amd64", "linux/arm64"].includes(String(spec.platform)) &&
      validNames(spec.imageEnvNames) && validNames(spec.envNames) && Array.isArray(spec.networks) && spec.networks.length <= 2 &&
      Array.isArray(spec.mounts) && spec.mounts.length <= 1);
    for (const network of spec.networks) validateAttachment(network, spec.identity as DockerIdentity);
    for (const mount of spec.mounts) validateMount(mount, spec.identity as DockerIdentity);
    const container = value as SandboxContainerSpec;
    if (["broker", "proxy", "helper"].includes(container.role)) check(same(container.imageEnvNames, BASE_ENV_NAMES));
    if (container.role === "service") {
      check(matches(container.generationId, /^docker-[a-f0-9]{32}$/u) && matches(container.databaseFingerprint, HASH) &&
        Number.isInteger(container.port) && container.port > 0 && container.port <= 65535 && container.mounts.length === 0 &&
        same(container.networks.map((net) => [net.role, net.aliases]), [["app", []], ["control", []]]) &&
        container.envNames.includes("EDEN_SANDBOX_BROKER_TOKEN") && container.envNames.includes("EDEN_SANDBOX_BROKER_URL") &&
        container.envNames.every((name) => !/^(?:DOCKER(?:_|$)|BUILDKIT(?:_|$)|BUILDX(?:_|$)|COMPOSE(?:_|$)|LD_|DYLD_|(?:HTTP|HTTPS|FTP|NO|ALL)_PROXY$|PATH$|HOME$|TMPDIR$|NODE_(?:OPTIONS|PATH)$|BASH_ENV$|ENV$|SHELLOPTS$|BASHOPTS$)/iu.test(name) &&
          (!name.startsWith("EDEN_SANDBOX_") || ["EDEN_SANDBOX_BROKER_TOKEN", "EDEN_SANDBOX_BROKER_URL"].includes(name))));
    } else if (container.role === "broker") {
      const config = obj(container.brokerConfig);
      check(exactKeys(config, [...identityKeys, "version", "engineId", "egress", "workerImageId", "proxyIpc"]));
      validateSandboxLedgerIdentity(Object.fromEntries([...identityKeys, "version", "engineId", "egress"].map((key) => [key, config[key]])));
      check(identityKeys.every((key) => config[key] === obj(container.identity)[key]) && config.engineId === container.engineId &&
        matches(config.workerImageId, DOCKER_IMAGE_ID) && (config.egress === "none" ? config.proxyIpc === null :
          exactKeys(config.proxyIpc, ["birth"]) && matches(obj(config.proxyIpc).birth, NONCE)) &&
        same(container.envNames, ["EDEN_SANDBOX_BROKER_CONFIG", "EDEN_SANDBOX_BROKER_TOKEN"]) &&
        same(container.networks.map((net) => [net.role, net.aliases]), [["control", [SANDBOX_BROKER_ALIAS]]]) &&
        container.mounts.length === 1 && container.mounts[0]?.role === "ledger" &&
        container.mounts[0].readOnly === false && container.mounts[0].noCopy === false);
    } else if (container.role === "proxy") {
      check(["registries", "public"].includes(container.egress) && container.envNames.length === 0 &&
        same(container.networks.map((net) => [net.role, net.aliases]), [["egress", []]]) && container.mounts.length === 1 &&
        container.mounts[0]?.role === "proxy-ipc" && container.mounts[0].readOnly === false && container.mounts[0].noCopy === false);
    } else if (container.role === "helper") {
      check(matches(container.probeNonce, NONCE) && ["inventory", "disk", "empty", "gateway"].includes(container.operation) && container.networks.length === 0);
      if (container.operation === "gateway") check(same(container.envNames, ["EDEN_SANDBOX_WITNESS_ADDRESS", "EDEN_SANDBOX_WITNESS_NONCE"]) && container.mounts.length === 0);
      else check(container.envNames.length === 0 && container.mounts.length === 1 &&
        container.mounts[0]?.noCopy === true && (container.operation !== "disk" ?
          container.mounts[0].role === "ledger" && container.mounts[0].readOnly === true :
          container.mounts[0].role === "helper" && container.mounts[0].readOnly === false &&
          container.mounts[0].name === probeName(container.probeNonce, "disk-volume")));
    } else {
      check(matches(container.reservationNonce, NONCE) && container.networks.length === 0 && container.mounts.length === 0 && container.envNames.length === 0);
    }
  }
  const result = value as SandboxResourceSpec;
  check(spec.name === expectedName(result) && same(spec.labels, expectedLabels(result)));
  return result;
}

export function validateSandboxResourceReceipt(value: unknown, expected?: SandboxIdentity): SandboxResourceReceipt {
  const receipt = obj(value);
  check(exactKeys(value, ["version", "spec", "specDigest", "id", "state"]) && receipt.version === 1);
  const spec = validateSandboxResourceSpec(receipt.spec, expected);
  check(receipt.specDigest === sandboxSpecDigest(spec) && (spec.kind === "volume" ? receipt.id === spec.name : matches(receipt.id, DOCKER_OBJECT_ID)));
  if (spec.kind !== "container") check(receipt.state === null);
  else {
    const state = obj(receipt.state);
    check(exactKeys(receipt.state, ["running", "restart", "networkIds"]) && typeof state.running === "boolean" &&
      ["no", "unless-stopped"].includes(String(state.restart)) && Array.isArray(state.networkIds) &&
      same(state.networkIds, sorted(state.networkIds)) && state.networkIds.every((id) => spec.networks.some((net) => net.id === id)) &&
      (spec.networks.length === 0 ? state.networkIds.length === 0 : state.networkIds.includes(spec.networks[0]!.id)) &&
      (!state.running || state.networkIds.length === spec.networks.length) &&
      (state.restart === "no" || ["broker", "service"].includes(spec.role)) && (spec.role !== "reservation" || state.running === false));
  }
  return value as SandboxResourceReceipt;
}

export function validateSandboxImageSpec(value: unknown, expected?: SandboxIdentity): SandboxImageSpec {
  validateBase(value, expected);
  const spec = obj(value);
  check(exactKeys(value, [...baseKeys, "release", "platform", "nodePin", "sourceContextDigest"]) && spec.kind === "image" &&
    ["worker-image", "broker-image", "proxy-image"].includes(String(spec.role)) && matches(spec.release, NONCE) &&
    ["linux/amd64", "linux/arm64"].includes(String(spec.platform)) && spec.nodePin === SANDBOX_NODE_PIN && matches(spec.sourceContextDigest, HASH));
  const result = value as SandboxImageSpec;
  check(result.name === expectedName(result) && same(result.labels, expectedLabels(result)));
  return result;
}

export function validateSandboxImageReceipt(value: unknown, expected?: SandboxIdentity): SandboxImageReceipt {
  const receipt = obj(value);
  check(exactKeys(value, ["version", "spec", "specDigest", "id", "os", "architecture", "envNames"]) && receipt.version === 1);
  const spec = validateSandboxImageSpec(receipt.spec, expected);
  check(receipt.specDigest === sandboxSpecDigest(spec) && matches(receipt.id, DOCKER_IMAGE_ID) && receipt.os === "linux" &&
    `linux/${String(receipt.architecture)}` === spec.platform && same(receipt.envNames,
      spec.role === "worker-image" ? sorted([...BASE_ENV_NAMES, "HOME", "LANG", "TERM", "TMPDIR"]) : BASE_ENV_NAMES));
  return value as SandboxImageReceipt;
}

function named<T extends SandboxResourceSpec>(spec: Omit<T, "name" | "labels">): T {
  const partial = spec as T;
  return validateSandboxResourceSpec({ ...spec, name: expectedName(partial), labels: expectedLabels(partial) }) as T;
}

export function sandboxNetworkSpec(input: SandboxIdentity & { readonly role: SandboxNetworkSpec["role"]; readonly birth?: string }): SandboxNetworkSpec {
  return named<SandboxNetworkSpec>({ version: 1, kind: "network", engineId: input.engineId, identity: input.identity,
    role: input.role, birth: input.role === "app" ? null : input.birth! });
}

export function sandboxVolumeSpec(input: SandboxIdentity & { readonly role: SandboxVolumeSpec["role"]; readonly birth: string; readonly probeNonce?: string }): SandboxVolumeSpec {
  return named<SandboxVolumeSpec>({ version: 1, kind: "volume", engineId: input.engineId, identity: input.identity,
    role: input.role, birth: input.birth, probeNonce: input.probeNonce ?? null });
}

export interface SandboxContainerInput extends SandboxIdentity {
  readonly release: string;
  readonly imageId: string;
  readonly platform: SandboxPlatform;
  readonly imageEnvNames: readonly string[];
}

function containerBase(input: SandboxContainerInput) {
  return { version: 1 as const, kind: "container" as const, engineId: input.engineId, identity: input.identity,
    release: input.release, imageId: input.imageId, platform: input.platform, imageEnvNames: sorted(input.imageEnvNames) };
}

function networkRef(receipt: SandboxResourceReceipt, identity: SandboxIdentity, aliases: readonly string[] = []): SandboxNetworkAttachment {
  const { spec, id } = validateSandboxResourceReceipt(receipt, identity);
  check(spec.kind === "network");
  return { role: spec.role, name: spec.name, id, aliases };
}

function mountRef(receipt: SandboxResourceReceipt, identity: SandboxIdentity, readOnly: boolean, noCopy: boolean): SandboxVolumeMount {
  const { spec } = validateSandboxResourceReceipt(receipt, identity);
  check(spec.kind === "volume");
  return { role: spec.role, name: spec.name, birth: spec.birth, destination: spec.role === "proxy-ipc" ? SANDBOX_IPC : SANDBOX_LEDGER, readOnly, noCopy };
}

export function sandboxServiceSpec(input: SandboxContainerInput & {
  readonly generationId: string; readonly databaseFingerprint: string; readonly port: number; readonly envNames: readonly string[];
  readonly app: SandboxResourceReceipt; readonly control: SandboxResourceReceipt;
}): SandboxContainerSpec {
  return named({ ...containerBase(input), role: "service", generationId: input.generationId, databaseFingerprint: input.databaseFingerprint,
    port: input.port, envNames: sorted([...input.envNames, "EDEN_SANDBOX_BROKER_URL", "EDEN_SANDBOX_BROKER_TOKEN"]),
    networks: [networkRef(input.app, input), networkRef(input.control, input)], mounts: [] } as Omit<SandboxContainerSpec, "name" | "labels">);
}

export function sandboxBrokerSpec(input: SandboxContainerInput & {
  readonly control: SandboxResourceReceipt; readonly ledger: SandboxResourceReceipt; readonly config: SandboxBrokerConfig;
}): SandboxContainerSpec {
  return named({ ...containerBase(input), role: "broker", brokerConfig: input.config,
    envNames: ["EDEN_SANDBOX_BROKER_CONFIG", "EDEN_SANDBOX_BROKER_TOKEN"],
    networks: [networkRef(input.control, input, [SANDBOX_BROKER_ALIAS])], mounts: [mountRef(input.ledger, input, false, false)] } as Omit<SandboxContainerSpec, "name" | "labels">);
}

export function sandboxProxySpec(input: SandboxContainerInput & {
  readonly egress: "registries" | "public"; readonly network: SandboxResourceReceipt; readonly ipc: SandboxResourceReceipt;
}): SandboxContainerSpec {
  return named({ ...containerBase(input), role: "proxy", egress: input.egress, envNames: [],
    networks: [networkRef(input.network, input)], mounts: [mountRef(input.ipc, input, false, false)] } as Omit<SandboxContainerSpec, "name" | "labels">);
}

export function sandboxOfflineHelperSpec(input: SandboxContainerInput & {
  readonly probeNonce: string; readonly operation: "inventory" | "disk" | "empty"; readonly volume: SandboxResourceReceipt;
}): SandboxContainerSpec {
  return named({ ...containerBase(input), role: "helper", probeNonce: input.probeNonce, operation: input.operation,
    envNames: [], networks: [], mounts: [mountRef(input.volume, input, input.operation !== "disk", true)] } as Omit<SandboxContainerSpec, "name" | "labels">);
}

export function sandboxGatewayHelperSpec(input: SandboxContainerInput & { readonly probeNonce: string }): SandboxContainerSpec {
  return named({ ...containerBase(input), role: "helper", probeNonce: input.probeNonce, operation: "gateway",
    envNames: ["EDEN_SANDBOX_WITNESS_ADDRESS", "EDEN_SANDBOX_WITNESS_NONCE"], networks: [], mounts: [] } as Omit<SandboxContainerSpec, "name" | "labels">);
}

export function sandboxReservationSpec(input: SandboxContainerInput & { readonly reservationNonce: string }): SandboxContainerSpec {
  return named({ ...containerBase(input), role: "reservation", reservationNonce: input.reservationNonce, envNames: [], networks: [], mounts: [] } as Omit<SandboxContainerSpec, "name" | "labels">);
}

const CONTAINER_FIELDS = [
  "ID", "Name", "Image", "Config.Labels", "State.Running", "State.ExitCode", "HostConfig.RestartPolicy.Name",
  "Mounts", "HostConfig.Mounts", "HostConfig.NetworkMode", "NetworkSettings.Networks", "HostConfig.PortBindings", "NetworkSettings.Ports",
  "HostConfig.Privileged", "HostConfig.Devices", "HostConfig.DeviceRequests", "HostConfig.PidMode", "Config.Entrypoint", "Config.Cmd",
  "Config.User", "Config.WorkingDir", "HostConfig.ReadonlyRootfs", "HostConfig.CapAdd", "HostConfig.CapDrop", "HostConfig.SecurityOpt",
  "HostConfig.Binds", "HostConfig.VolumesFrom", "HostConfig.Tmpfs", "HostConfig.ExtraHosts", "HostConfig.PublishAllPorts",
  "HostConfig.IpcMode", "HostConfig.CgroupnsMode", "HostConfig.NanoCPUs", "HostConfig.Memory", "HostConfig.MemorySwap", "HostConfig.PidsLimit", "HostConfig.Init",
  "Config.StopTimeout",
] as const;
export const SANDBOX_ID_FIELD: Readonly<Record<"container" | "network" | "volume" | "image", string>> = { container: "ID", network: "ID", image: "ID", volume: "Name" };
type ContainerView = Record<typeof CONTAINER_FIELDS[number], unknown>;
const empty = (value: unknown) => value === null || value === undefined || (Array.isArray(value) ? value.length === 0 : typeof value === "object" && Object.keys(value).length === 0);

async function containerView(engine: DockerEngine, identifier: string): Promise<ContainerView | undefined> {
  const fields = await engine.inspect<unknown[]>("container", identifier, CONTAINER_FIELDS);
  if (fields === undefined) return undefined;
  check(Array.isArray(fields) && fields.length === CONTAINER_FIELDS.length);
  return Object.fromEntries(CONTAINER_FIELDS.map((field, index) => [field, fields[index]])) as ContainerView;
}

async function environmentNames(engine: DockerEngine, kind: "container" | "image", identifier: string): Promise<readonly string[]> {
  const text = await engine.read([kind, "inspect", "--format", '{{range .Config.Env}}{{println (index (split . "=") 0)}}{{end}}', identifier]);
  const names = text === "" ? [] : text.split("\n");
  check(names.every((name) => matches(name, ENV_NAME)) && names.length === new Set(names).size);
  return sorted(names);
}

async function environmentEquals(engine: DockerEngine, identifier: string, name: string, value: string): Promise<void> {
  const text = await engine.read(["container", "inspect", "--format", `{{range .Config.Env}}{{if eq (index (split . "=") 0) ${JSON.stringify(name)}}}{{json .}}{{end}}{{end}}`, identifier]);
  let actual: unknown;
  try { actual = JSON.parse(text); } catch { refuse(); }
  check(actual === `${name}=${value}`);
}

const FORWARDED_PROXY_TEMPLATE = `{{range .Config.Env}}${SANDBOX_PROXY_ENV_NAMES.map((name) =>
  `{{if eq (index (split . "=") 0) ${JSON.stringify(name)}}}{{println (json .)}}{{end}}`).join("")}{{end}}`;

async function forwardedProxyEnvironment(engine: DockerEngine, identifier: string): Promise<void> {
  const text = await engine.read(["container", "inspect", "--format", FORWARDED_PROXY_TEMPLATE, identifier]);
  check(text.split("\n").filter(Boolean).every((line) => {
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { return false; }
    return typeof entry === "string" && SANDBOX_PROXY_ENV_NAMES.some((name) => entry === name || entry === `${name}=`);
  }));
}

async function safeImageConfig(engine: DockerEngine, spec: SandboxContainerSpec) {
  const image = await engine.inspect<[string, string, string, unknown, unknown, unknown, unknown, unknown, unknown]>("image", spec.imageId,
    ["ID", "Os", "Architecture", "Config.Entrypoint", "Config.Cmd", "Config.User", "Config.WorkingDir", "Config.Volumes", "Config.Labels"]);
  check(image !== undefined && image[0] === spec.imageId && image[1] === "linux" && `linux/${image[2]}` === spec.platform && empty(image[7]) &&
    same(await environmentNames(engine, "image", spec.imageId), spec.imageEnvNames) &&
    Object.keys(obj(image[8])).every((key) => !key.startsWith("dev.eden.") || Object.hasOwn(spec.labels, key)));
  if (["broker", "helper"].includes(spec.role)) check(same(image[3], BROKER_ENTRYPOINT) && empty(image[4]) && image[5] === "" && image[6] === "");
  if (spec.role === "proxy") check(same(image[3], ["node", "/opt/eden-egress/proxy.mjs"]) && empty(image[4]) && image[5] === "1000:1000" && image[6] === "");
  if (spec.role === "service") check(same(image[3], SERVICE_ENTRYPOINT));
  return { entrypoint: image[3], command: image[4], user: image[5], workingDir: image[6] };
}

function sameLabels(expected: Readonly<Record<string, string>>, actual: unknown) {
  const found = obj(actual);
  return Object.entries(expected).every(([key, value]) => found[key] === value) &&
    Object.keys(found).every((key) => !key.startsWith("dev.eden.") || Object.hasOwn(expected, key));
}

function containerEntry(spec: SandboxContainerSpec, image: Awaited<ReturnType<typeof safeImageConfig>>) {
  if (spec.role === "helper" && spec.operation === "gateway") return { entrypoint: ["/usr/local/bin/node"], command: ["/opt/eden-sandbox/gateway.mjs"] };
  if (spec.role === "helper" && spec.operation === "empty") return { entrypoint: ["/usr/local/bin/node"], command: ["-e", EMPTY_LEDGER] };
  if (spec.role === "helper") return { entrypoint: ["/usr/local/bin/node"], command: ["/opt/eden-sandbox/offline.mjs", spec.operation] };
  if (spec.role === "reservation") return { entrypoint: ["/bin/false"], command: null };
  if (spec.role === "proxy") return { entrypoint: image.entrypoint, command: [spec.egress, `${SANDBOX_IPC}/proxy.sock`] };
  return { entrypoint: image.entrypoint, command: image.command };
}

async function verifyContainer(engine: DockerEngine, spec: SandboxContainerSpec, id: string, actual: ContainerView): Promise<SandboxContainerState> {
  const image = await safeImageConfig(engine, spec);
  const entry = containerEntry(spec, image);
  const running = actual["State.Running"];
  const restart = actual["HostConfig.RestartPolicy.Name"];
  check(actual.ID === id && actual.Name === `/${spec.name}` && actual.Image === spec.imageId && sameLabels(spec.labels, actual["Config.Labels"]) &&
    typeof running === "boolean" && ["no", "unless-stopped"].includes(String(restart)) &&
    (restart === "no" || ["broker", "service"].includes(spec.role)) &&
    (spec.role !== "reservation" || running === false) &&
    same(actual["Config.Entrypoint"], entry.entrypoint) && same(actual["Config.Cmd"] ?? [], entry.command ?? []) &&
    actual["Config.User"] === (spec.role === "helper" && spec.operation === "gateway" ? "1000:1000" : image.user) && actual["Config.WorkingDir"] === image.workingDir &&
    actual["HostConfig.Privileged"] === false && empty(actual["HostConfig.Devices"]) && empty(actual["HostConfig.DeviceRequests"]) &&
    actual["HostConfig.PidMode"] === "" && empty(actual["HostConfig.CapAdd"]) && same(actual["HostConfig.CapDrop"], ["ALL"]) &&
    (same(actual["HostConfig.SecurityOpt"], ["no-new-privileges"]) || same(actual["HostConfig.SecurityOpt"], ["no-new-privileges:true"])) &&
    empty(actual["HostConfig.Binds"]) && empty(actual["HostConfig.VolumesFrom"]) && empty(actual["HostConfig.Tmpfs"]) &&
    actual["HostConfig.PublishAllPorts"] === false && actual["HostConfig.ReadonlyRootfs"] === ["proxy", "helper", "reservation"].includes(spec.role) &&
    actual["HostConfig.IpcMode"] === "private" && actual["HostConfig.CgroupnsMode"] === "private" &&
    actual["HostConfig.NanoCPUs"] === 0 && actual["HostConfig.Memory"] === 0 && actual["HostConfig.MemorySwap"] === 0 &&
    (actual["HostConfig.PidsLimit"] === null || actual["HostConfig.PidsLimit"] === 0) &&
    (actual["HostConfig.Init"] === null || actual["HostConfig.Init"] === false) &&
    actual["Config.StopTimeout"] === (spec.role === "service" ? EVE_SERVICE_STOP_TIMEOUT_SECONDS : null));
  const requested = spec.role === "service" ? { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: String(spec.port) }] } : {};
  check(same(actual["HostConfig.PortBindings"] ?? {}, requested));
  if (running) {
    const ports = obj(actual["NetworkSettings.Ports"]);
    check(spec.role === "service" ? same(ports, requested) : Object.values(ports).every((port) => port === null));
  }
  check(spec.role === "service" ? same(actual["HostConfig.ExtraHosts"], ["host.docker.internal:host-gateway"]) : empty(actual["HostConfig.ExtraHosts"]));
  const mounts = actual.Mounts;
  const hostMounts = actual["HostConfig.Mounts"];
  check(Array.isArray(mounts) && Array.isArray(hostMounts ?? []) && mounts.length === spec.mounts.length + (spec.role === "broker" ? 1 : 0) &&
    ((hostMounts ?? []) as unknown[]).length === mounts.length);
  for (const expected of spec.mounts) {
    const mount = (mounts as unknown[]).map(obj).find((mount) => mount.Destination === expected.destination);
    const host = ((hostMounts ?? []) as unknown[]).map(obj).find((mount) => mount.Target === expected.destination);
    check(mount !== undefined && host !== undefined && mount.Type === "volume" && mount.Name === expected.name && mount.Driver === "local" &&
      mount.RW === !expected.readOnly && host.Type === "volume" && host.Source === expected.name && Boolean(host.ReadOnly) === expected.readOnly &&
      Boolean(obj(host.VolumeOptions).NoCopy) === expected.noCopy && empty(obj(host.VolumeOptions).DriverConfig) &&
      empty(obj(host.VolumeOptions).Labels) && !Object.hasOwn(host, "BindOptions"));
    const volume = await engine.inspect<[string, string, string, unknown, unknown]>("volume", expected.name, ["Name", "Driver", "Scope", "Options", "Labels"]);
    check(volume !== undefined && volume[0] === expected.name && volume[1] === "local" && volume[2] === "local" && empty(volume[3]));
    const expectedVolume = expected.role === "helper" ? sandboxVolumeSpec({ engineId: spec.engineId, identity: spec.identity, role: "helper",
      birth: expected.birth, probeNonce: spec.role === "helper" ? spec.probeNonce : "" }) :
      sandboxVolumeSpec({ engineId: spec.engineId, identity: spec.identity, role: expected.role, birth: expected.birth });
    check(sameLabels(expectedVolume.labels, volume[4]));
  }
  if (spec.role === "broker") {
    const bind = (mounts as unknown[]).map(obj).find((mount) => mount.Destination === "/var/run/docker.sock");
    const host = ((hostMounts ?? []) as unknown[]).map(obj).find((mount) => mount.Target === "/var/run/docker.sock");
    check(bind?.Type === "bind" && bind.Source === "/var/run/docker.sock" && bind.RW === true &&
      host?.Type === "bind" && host.Source === "/var/run/docker.sock" && host.ReadOnly !== true &&
      empty(host.BindOptions) && !Object.hasOwn(host, "VolumeOptions"));
  }
  const networkMode = spec.role === "helper" && spec.operation === "gateway" ? "host" : spec.networks[0]?.id ?? "none";
  check(actual["HostConfig.NetworkMode"] === networkMode);
  const nets = obj(actual["NetworkSettings.Networks"]);
  const attached: string[] = [];
  for (const [name, value] of Object.entries(nets)) {
    if (["none", "host"].includes(networkMode) && name === networkMode) {
      check(Object.keys(nets).length === 1 && empty(obj(value).Aliases));
      continue;
    }
    const expected = spec.networks.find((net) => net.name === name);
    check(expected !== undefined);
    const network = obj(value);
    check(network.NetworkID === expected.id || (!running && network.NetworkID === ""));
    const networkByName = await engine.inspect<[string, string]>("network", name, ["ID", "Name"]);
    check(networkByName?.[0] === expected.id && networkByName[1] === name);
    const aliases = network.Aliases ?? [];
    check(Array.isArray(aliases) && expected.aliases.every((alias) => aliases.includes(alias)) &&
      aliases.every((alias) => [spec.name, id.slice(0, 12), ...expected.aliases].includes(alias)));
    check(empty(network.Links) && empty(network.DriverOpts) && empty(network.IPAMConfig));
    attached.push(expected.id);
  }
  check(spec.networks.length === 0 ? attached.length === 0 : attached.includes(spec.networks[0]!.id));
  if (running) check(attached.length === spec.networks.length);
  const expectedEnv = sorted([...spec.imageEnvNames.filter((name) => !SANDBOX_PROXY_ENV_NAMES.includes(name as typeof SANDBOX_PROXY_ENV_NAMES[number])), ...spec.envNames]);
  const names = await environmentNames(engine, "container", id);
  check(same(names.filter((name) => !SANDBOX_PROXY_ENV_NAMES.includes(name as typeof SANDBOX_PROXY_ENV_NAMES[number])), expectedEnv));
  await forwardedProxyEnvironment(engine, id);
  if (spec.role === "broker") await environmentEquals(engine, id, "EDEN_SANDBOX_BROKER_CONFIG", JSON.stringify(spec.brokerConfig));
  if (spec.role === "service") await environmentEquals(engine, id, "EDEN_SANDBOX_BROKER_URL", `http://${SANDBOX_BROKER_ALIAS}:17800`);
  return { running, restart: restart as SandboxRestart, networkIds: sorted(attached) };
}

function labelArgs(value: Readonly<Record<string, string>>): string[] {
  return Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, value]) => ["--label", `${name}=${value}`]);
}

async function inspectResource(engine: DockerEngine, receipt: SandboxResourceReceipt): Promise<SandboxResourceReceipt | undefined> {
  const { spec, id } = validateSandboxResourceReceipt(receipt, { engineId: engine.id, identity: receipt.spec.identity });
  await engine.assertPinned();
  let state: SandboxContainerState | null = null;
  if (spec.kind === "container") {
    const named = await containerView(engine, spec.name);
    const exact = await containerView(engine, id);
    if (named === undefined && exact === undefined) { await engine.assertPinned(); return undefined; }
    check(named?.ID === id && exact !== undefined);
    state = await verifyContainer(engine, spec, id, exact);
  } else if (spec.kind === "network") {
    const fields = ["ID", "Name", "Driver", "Scope", "Internal", "Attachable", "Ingress", "EnableIPv6", "Options", "Labels"];
    const named = await engine.inspect<unknown[]>("network", spec.name, fields);
    const exact = await engine.inspect<unknown[]>("network", id, fields);
    if (named === undefined && exact === undefined) { await engine.assertPinned(); return undefined; }
    check(named?.[0] === id && exact !== undefined && exact[0] === id && exact[1] === spec.name && exact[2] === "bridge" && exact[3] === "local" &&
      exact[4] === (spec.role === "control") && exact[5] === false && exact[6] === false && exact[7] === false && empty(exact[8]) && sameLabels(spec.labels, exact[9]));
  } else {
    const volume = await engine.inspect<unknown[]>("volume", spec.name, ["Name", "Driver", "Scope", "Options", "Labels"]);
    if (volume === undefined) { await engine.assertPinned(); return undefined; }
    check(volume[0] === spec.name && volume[1] === "local" && volume[2] === "local" && empty(volume[3]) && sameLabels(spec.labels, volume[4]));
  }
  await engine.assertPinned();
  return validateSandboxResourceReceipt({ ...receipt, state });
}

function readLines(text: string, pattern: RegExp): string[] {
  const rows = text === "" ? [] : text.split("\n");
  check(rows.every((row) => pattern.test(row)) && rows.length === new Set(rows).size);
  return rows;
}

export function sandboxResourceOperations(engine: DockerEngine): SandboxResourceOperations {
  const inspect = (receipt: SandboxResourceReceipt) => inspectResource(engine, receipt);
  const required = async (receipt: SandboxResourceReceipt) => {
    const result = await inspect(receipt);
    check(result !== undefined);
    return result;
  };
  const mutate = async (receipt: SandboxResourceReceipt, args: readonly string[], accept: (receipt: SandboxResourceReceipt) => boolean) => {
    await engine.mutate(args).catch(() => undefined);
    const after = await required(receipt);
    if (!accept(after)) throw dockerFailure("DEPLOY_INDETERMINATE", "The exact sandbox mutation did not have a verified final state.");
    return after;
  };
  const consumers = async (receipt: SandboxResourceReceipt): Promise<readonly SandboxConsumer[]> => {
    const found = await inspect(receipt);
    if (found === undefined) return [];
    const { spec } = receipt;
    check(spec.kind !== "container");
    const args = ["ps", "--all", "--no-trunc", ...(spec.kind === "volume" ? ["--filter", `volume=${spec.name}`] : []), "--format", "{{.ID}}"];
    const ids = readLines(await engine.read(args), DOCKER_OBJECT_ID);
    const result: SandboxConsumer[] = [];
    for (const id of ids) {
      const data = await engine.inspect<[string, string, boolean, unknown, unknown]>("container", id,
        ["ID", "Name", "State.Running", "Mounts", "NetworkSettings.Networks"]);
      check(data !== undefined && data[0] === id && typeof data[1] === "string" && data[1].startsWith("/") && typeof data[2] === "boolean");
      const uses = spec.kind === "volume" ? Array.isArray(data[3]) && data[3].some((mount) => obj(mount).Type === "volume" && obj(mount).Name === spec.name) :
        Object.entries(obj(data[4])).some(([name, net]) => name === spec.name || obj(net).NetworkID === receipt.id);
      if (uses) result.push({ id, name: data[1].slice(1), running: data[2] });
    }
    check(same(ids, readLines(await engine.read(args), DOCKER_OBJECT_ID)));
    await engine.assertPinned();
    return result;
  };
  return {
    inspect,
    consumers,
    async create(value, values = {}) {
      const spec = validateSandboxResourceSpec(value, { engineId: engine.id, identity: value.identity });
      await engine.assertPinned();
      check(await engine.inspect(spec.kind, spec.name, [SANDBOX_ID_FIELD[spec.kind]]) === undefined);
      let args: string[];
      let environment: Readonly<Record<string, string>> | undefined;
      if (spec.kind === "network") {
        check(Object.keys(values).length === 0);
        args = ["network", "create", "--driver", "bridge", "--scope", "local", ...(spec.role === "control" ? ["--internal"] : []), ...labelArgs(spec.labels), spec.name];
      } else if (spec.kind === "volume") {
        check(Object.keys(values).length === 0);
        args = ["volume", "create", "--driver", "local", ...labelArgs(spec.labels), spec.name];
      } else {
        const image = await safeImageConfig(engine, spec);
        const ownedValues: Record<string, string> = {};
        if (spec.role === "broker") ownedValues.EDEN_SANDBOX_BROKER_CONFIG = JSON.stringify(spec.brokerConfig);
        if (spec.role === "service") ownedValues.EDEN_SANDBOX_BROKER_URL = `http://${SANDBOX_BROKER_ALIAS}:17800`;
        const provided = spec.envNames.filter((name) => !Object.hasOwn(ownedValues, name));
        check(same(sorted(Object.keys(values)), provided) && Object.values(values).every((value) => typeof value === "string" && !value.includes("\0")));
        if (spec.role === "broker" || spec.role === "service") check(matches(values.EDEN_SANDBOX_BROKER_TOKEN, HASH));
        if (spec.role === "helper" && spec.operation === "gateway") check(isIP(values.EDEN_SANDBOX_WITNESS_ADDRESS ?? "") !== 0 && matches(values.EDEN_SANDBOX_WITNESS_NONCE, HASH));
        environment = { ...values, ...ownedValues };
        const first = spec.networks[0];
        args = ["create", "--name", spec.name, "--platform", spec.platform, "--restart", "no", "--network", spec.role === "helper" && spec.operation === "gateway" ? "host" : first?.id ?? "none",
          ...first?.aliases.flatMap((alias) => ["--network-alias", alias]) ?? [],
          "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--ipc", "private", "--cgroupns", "private",
          ...(["proxy", "helper", "reservation"].includes(spec.role) ? ["--read-only"] : []),
          ...(spec.role === "service" ? ["--stop-timeout", String(EVE_SERVICE_STOP_TIMEOUT_SECONDS), "--add-host", "host.docker.internal:host-gateway",
            "--publish", `127.0.0.1:${spec.port}:8080`] : []),
          ...(spec.role === "broker" ? ["--mount", "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock"] : []),
          ...spec.mounts.flatMap((mount) => ["--mount", `type=volume,src=${mount.name},dst=${mount.destination}${mount.readOnly ? ",readonly" : ""}${mount.noCopy ? ",volume-nocopy" : ""}`]),
          ...labelArgs(spec.labels), ...SANDBOX_PROXY_ENV_NAMES.flatMap((name) => ["--env", name]),
          ...spec.envNames.flatMap((name) => ["--env", name])];
        if (spec.role === "helper") args.push("--interactive", "--entrypoint", "/usr/local/bin/node", ...(spec.operation === "gateway" ? ["--user", "1000:1000"] : []));
        if (spec.role === "reservation") args.push("--entrypoint", "/bin/false");
        args.push(spec.imageId);
        const entry = containerEntry(spec, image);
        if (spec.role === "helper" || spec.role === "proxy") args.push(...entry.command as string[]);
      }
      let id: string;
      try { id = await engine.mutate(args, environment); }
      catch (error) {
        if (obj(error).code === "EVE_DEPLOY_BUSY") throw dockerFailure("EVE_DEPLOY_BUSY", "A Docker mutation reservation already exists for this selector.",
          "Inspect the exact reservation and preserve its evidence. Never steal a running or stale reservation.");
        throw dockerFailure("DEPLOY_INDETERMINATE", "Docker did not return a full sandbox creation receipt. Preserve the create intent without adopting the object.");
      }
      check(spec.kind === "volume" ? id === spec.name : matches(id, DOCKER_OBJECT_ID));
      const receipt = validateSandboxResourceReceipt({ version: 1, spec, specDigest: sandboxSpecDigest(spec), id,
        state: spec.kind === "container" ? { running: false, restart: "no", networkIds: spec.networks[0] === undefined ? [] : [spec.networks[0].id] } : null });
      const result = await required(receipt);
      check(result.state === null || (!result.state.running && result.state.restart === "no" && same(result.state.networkIds, receipt.state!.networkIds)));
      if (spec.kind !== "container") check((await consumers(result)).length === 0);
      return result;
    },
    async stop(receipt) {
      const before = await required(receipt);
      check(before.spec.kind === "container" && before.state?.restart === "no");
      if (!before.state.running) return before;
      return mutate(before, ["stop", ...(before.spec.role === "service" ? [] : ["--time", "10"]), before.id],
        (after) => after.state?.running === false && after.state.restart === "no");
    },
    async setRestart(receipt, restart) {
      check(restart === "no" || restart === "unless-stopped");
      const before = await required(receipt);
      check(before.spec.kind === "container" && (restart === "no" || ["broker", "service"].includes(before.spec.role)));
      if (before.state?.restart === restart) return before;
      return mutate(before, ["update", "--restart", restart, before.id], (after) => after.state?.restart === restart);
    },
    async start(receipt) {
      const before = await required(receipt);
      check(before.spec.kind === "container" && (before.spec.role !== "helper" || before.spec.operation === "gateway") && before.spec.role !== "reservation" && before.state?.restart === "no" &&
        before.state.networkIds.length === before.spec.networks.length);
      if (before.state.running) return before;
      return mutate(before, ["start", before.id], (after) => after.state?.running === true && after.state.restart === "no");
    },
    async connect(receipt, networkId) {
      const before = await required(receipt);
      check(before.spec.kind === "container" && before.spec.role === "service" && before.state?.running === false && before.state.restart === "no");
      const network = before.spec.networks.find((network) => network.id === networkId);
      check(network !== undefined);
      if (before.state.networkIds.includes(networkId)) return before;
      return mutate(before, ["network", "connect", networkId, before.id], (after) => after.state?.networkIds.includes(networkId) === true);
    },
    async remove(receipt) {
      const before = await inspect(receipt);
      if (before === undefined) return;
      if (before.spec.kind === "container") check(before.state?.running === false && before.state.restart === "no");
      else check((await consumers(before)).length === 0);
      await engine.mutate(before.spec.kind === "container" ? ["rm", before.id] : [before.spec.kind, "rm", before.id]).catch(() => undefined);
      if (await inspect(before) !== undefined) throw dockerFailure("CLEANUP_UNVERIFIED", "The exact sandbox resource was not verified absent after removal.");
    },
    async inventory(identity) {
      validateIdentity(identity);
      await engine.assertPinned();
      const filters = ["--filter", `label=dev.eden.environment=${identity.environment}`, "--filter", `label=dev.eden.name=${identity.name}`];
      const key = dockerTargetKey(identity.environment, identity.name);
      const scan = async (command: readonly string[], names: readonly string[], format: string, pattern: RegExp) => {
        const results = await Promise.all([filters, ...names.map((name) => ["--filter", `name=${name}`])].map(async (filter) =>
          readLines(await engine.read([...command, ...filter, "--format", format]), pattern)));
        return sorted(results.flat());
      };
      const containers = await scan(["ps", "--all", "--no-trunc"], [
        `eden-docker-service-${key}-`, newName(identity, "broker"), newName(identity, "proxy"), dockerReservationName(key), newName(identity, "worker"),
      ], "{{.ID}}", DOCKER_OBJECT_ID);
      const networks = await scan(["network", "ls", "--no-trunc"], [dockerResourceNames(identity, identity.instance).networkName,
        newName(identity, "control"), newName(identity, "egress")], "{{.ID}}", DOCKER_OBJECT_ID);
      const volumes = await scan(["volume", "ls"], [newName(identity, "ledger"), newName(identity, "proxy-ipc"), newName(identity, "workspace")],
        "{{.Name}}", /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u);
      await engine.assertPinned();
      return { containers, networks, volumes };
    },
  };
}

export async function sandboxNativePlatform(engine: DockerEngine): Promise<SandboxPlatform> {
  await engine.assertPinned();
  let arch: unknown;
  try { arch = JSON.parse(await engine.read(["info", "--format", "{{json .Architecture}}"])); } catch { refuse(); }
  const platform = ["aarch64", "arm64"].includes(String(arch)) ? "linux/arm64" : ["x86_64", "amd64"].includes(String(arch)) ? "linux/amd64" : undefined;
  check(platform !== undefined);
  await engine.assertPinned();
  return platform;
}

const assetsRoot = new URL(import.meta.url.endsWith(".ts") ? "../dist/" : "./", import.meta.url);

async function imageContext(role: SandboxImageSpec["role"]): Promise<{ tar: Buffer; digest: string; dockerfile: string }> {
  const root = fileURLToPath(new URL(role === "proxy-image" ? "docker-sandbox-egress/" : "sandbox-docker/", assetsRoot));
  const dockerfile = role === "proxy-image" ? "Dockerfile" : role === "broker-image" ? "broker.Dockerfile" : "worker.Dockerfile";
  try {
    check(await realpath(root) === root.replace(/\/$/u, "") && (await lstat(root)).isDirectory());
    const names = (await readdir(root)).sort();
    check(names.length > 0 && names.length <= 32 && names.every((name) => /^[a-z][a-z0-9.-]*\.(?:mjs|c|Dockerfile)$/u.test(name) || name === "Dockerfile"));
    const entries: Buffer[] = [];
    let total = 0;
    let source = "";
    for (const name of names) {
      const path = join(root, name);
      const before = await lstat(path, { bigint: true });
      check(before.isFile() && before.nlink === 1n && before.size <= 1024n * 1024n && await realpath(path) === path);
      const bytes = await readFile(path);
      const after = await lstat(path, { bigint: true });
      check(before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs);
      total += bytes.length;
      check(total <= 4 * 1024 * 1024);
      if (name === dockerfile) source = bytes.toString("utf8");
      const header = Buffer.alloc(512);
      header.write(name, 0, 100, "utf8");
      for (const [offset, size, value] of [[100, 8, 0o644], [108, 8, 0], [116, 8, 0], [124, 12, bytes.length], [136, 12, 0]] as const) {
        header.write(`${value.toString(8).padStart(size - 1, "0")}\0`, offset, size, "ascii");
      }
      header.fill(32, 148, 156);
      header.write("0", 156, 1, "ascii");
      header.write("ustar\0", 257, 6, "ascii");
      header.write("00", 263, 2, "ascii");
      header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
      entries.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
    }
    const from = source.split("\n").filter((line) => /^FROM /u.test(line));
    check(from.length === (role === "worker-image" ? 2 : 1) && from.every((line) => line === `FROM ${SANDBOX_NODE_PIN}` || line === `FROM ${SANDBOX_NODE_PIN} AS init`));
    const tar = Buffer.concat([...entries, Buffer.alloc(1024)]);
    return { tar, digest: createHash("sha256").update(tar).digest("hex"), dockerfile };
  } catch {
    throw dockerFailure("EVE_DOCKER_SANDBOX_POLICY", "The installed sandbox image assets do not prove the reviewed source context and exact Node pin.",
      "Restore the matching installed Eden distribution and rerun the internal preflight.");
  }
}

export async function sandboxImageSpecs(engine: DockerEngine, identity: DockerIdentity, release: string, includeProxy: boolean): Promise<readonly SandboxImageSpec[]> {
  validateIdentity(identity);
  check(matches(release, NONCE) && typeof includeProxy === "boolean");
  const platform = await sandboxNativePlatform(engine);
  const result: SandboxImageSpec[] = [];
  for (const role of ["worker-image", "broker-image", ...(includeProxy ? ["proxy-image"] : [])] as SandboxImageSpec["role"][]) {
    const context = await imageContext(role);
    const partial = { version: 1 as const, kind: "image" as const, role, engineId: engine.id, identity, release, platform,
      nodePin: SANDBOX_NODE_PIN, sourceContextDigest: context.digest };
    const spec = partial as SandboxImageSpec;
    result.push(validateSandboxImageSpec({ ...partial, name: expectedName(spec), labels: expectedLabels(spec) }));
  }
  return result;
}

async function buildDiskReserve() {
  if (process.platform !== "darwin") return;
  try {
    const { stdout } = await promisify(execFile)("df", ["-k", "/System/Volumes/Data"], { timeout: 5000, maxBuffer: 8192, env: { PATH: process.env.PATH } });
    const available = stdout.trim().split("\n").at(-1)?.trim().split(/\s+/u)[3];
    check(available !== undefined && /^\d+$/u.test(available) && BigInt(available) >= 8n * 1024n * 1024n);
  } catch {
    throw dockerFailure("EVE_DOCKER_SANDBOX_DISK", "The Mac data volume does not prove the required 8 GiB build reserve.",
      "Free storage on /System/Volumes/Data before rerunning the internal sandbox build. Do not restart or prune the Docker engine.");
  }
}

export async function inspectSandboxImage(engine: DockerEngine, receipt: SandboxImageReceipt): Promise<boolean> {
  const verified = validateSandboxImageReceipt(receipt, { engineId: engine.id, identity: receipt.spec.identity });
  await engine.assertPinned();
  const fields = ["ID", "Os", "Architecture", "Config.Labels", "Config.Entrypoint", "Config.Cmd", "Config.User", "Config.WorkingDir", "Config.Volumes", "Config.ExposedPorts"];
  const tagged = await engine.inspect<unknown[]>("image", verified.spec.name, fields);
  const image = await engine.inspect<unknown[]>("image", verified.id, fields);
  if (tagged === undefined && image === undefined) { await engine.assertPinned(); return false; }
  check(image !== undefined && tagged?.[0] === verified.id && image[0] === verified.id && image[1] === "linux" && image[2] === verified.architecture &&
    sameLabels(verified.spec.labels, image[3]) && empty(image[8]) && empty(image[9]) && same(await environmentNames(engine, "image", verified.id), verified.envNames));
  if (verified.spec.role === "worker-image") check(same(image[4], ["/opt/eden-sandbox/worker-init"]) && same(image[5], ["none"]) && image[6] === "1000:1000" && image[7] === "/workspace");
  else if (verified.spec.role === "broker-image") check(same(image[4], BROKER_ENTRYPOINT) && empty(image[5]) && image[6] === "" && image[7] === "");
  else check(same(image[4], ["node", "/opt/eden-egress/proxy.mjs"]) && empty(image[5]) && image[6] === "1000:1000" && image[7] === "");
  await engine.assertPinned();
  return true;
}

export async function buildSandboxImage(engine: DockerEngine, value: SandboxImageSpec): Promise<SandboxImageReceipt> {
  const spec = validateSandboxImageSpec(value, { engineId: engine.id, identity: value.identity });
  check(spec.platform === await sandboxNativePlatform(engine));
  const context = await imageContext(spec.role);
  check(context.digest === spec.sourceContextDigest);
  check(await engine.inspect("image", spec.name, ["ID"]) === undefined);
  await buildDiskReserve();
  const result = await runSandboxDockerCli(engine, ["build", "--quiet", "--network", "none", "--platform", spec.platform, "--file", context.dockerfile,
    "--tag", spec.name, ...labelArgs(spec.labels), ...SANDBOX_PROXY_ENV_NAMES.flatMap((name) => ["--build-arg", name]), "-"],
  { stdin: context.tar, timeoutMs: 1_800_000, maxOutputBytes: 8192 });
  check(result.exitCode === 0);
  const id = result.stdout.toString("utf8").trim();
  check(DOCKER_IMAGE_ID.test(id));
  const receipt = validateSandboxImageReceipt({ version: 1, spec, specDigest: sandboxSpecDigest(spec), id, os: "linux",
    architecture: spec.platform.slice(6), envNames: spec.role === "worker-image" ? sorted([...BASE_ENV_NAMES, "HOME", "LANG", "TERM", "TMPDIR"]) : BASE_ENV_NAMES });
  check(await inspectSandboxImage(engine, receipt));
  return receipt;
}

export interface SandboxRetainedImage {
  readonly id: string;
  readonly reason: "shared" | "in-use" | "ownership-unproven" | "removal-unverified";
}

export async function retireSandboxImage(engine: DockerEngine, receipt: SandboxImageReceipt): Promise<SandboxRetainedImage | undefined> {
  validateSandboxImageReceipt(receipt, { engineId: engine.id, identity: receipt.spec.identity });
  await engine.assertPinned();
  try {
    if (!await inspectSandboxImage(engine, receipt)) return undefined;
  } catch { return { id: receipt.id, reason: "ownership-unproven" }; }
  const image = await engine.inspect<[string, string[] | null, string[] | null]>("image", receipt.id, ["ID", "RepoTags", "RepoDigests"]);
  if (image?.[0] !== receipt.id) return { id: receipt.id, reason: "ownership-unproven" };
  if (!same(image[1], [`${receipt.spec.name}:latest`]) || !empty(image[2])) return { id: receipt.id, reason: "shared" };
  const consumers = readLines(await engine.read(["ps", "--all", "--no-trunc", "--filter", `ancestor=${receipt.id}`, "--format", "{{.ID}}"]), DOCKER_OBJECT_ID);
  if (consumers.length > 0) return { id: receipt.id, reason: "in-use" };
  await engine.mutate(["image", "rm", "--no-prune", `${receipt.spec.name}:latest`]).catch(() => undefined);
  const tagged = await engine.inspect("image", receipt.spec.name, ["ID"]);
  const exact = await engine.inspect("image", receipt.id, ["ID"]);
  await engine.assertPinned();
  return tagged === undefined && exact === undefined ? undefined : { id: receipt.id, reason: "removal-unverified" };
}

export interface SandboxSessionInspection {
  readonly version: 1;
  readonly identity: SandboxLedgerIdentity;
  readonly row: SandboxSessionRow;
  readonly worker: { readonly id: string; readonly name: string; readonly running: boolean; readonly restart: "no" } | null;
  readonly workspace: { readonly name: string; readonly birth: string; readonly driver: "local"; readonly scope: "local"; readonly consumers: readonly string[] } | null;
}

export async function inspectSandboxSession(engine: DockerEngine, identityValue: SandboxLedgerIdentity, rowValue: SandboxSessionRow): Promise<SandboxSessionInspection> {
  const identity = validateSandboxLedgerIdentity(identityValue);
  check(identity.engineId === engine.id);
  const row = validateSandboxSessionRow(rowValue, identity.egress);
  check(row.volume !== "intent" && row.worker?.stage !== "intent");
  try {
    const { Docker } = await import(new URL("sandbox-docker/engine.mjs", assetsRoot).href);
    const docker = new Docker(identity, { socket: engine.socket.slice("unix://".length) });
    await engine.assertPinned();
    await docker.pin();
    const actual = await docker.worker(row);
    if (actual !== undefined) {
      const mounts = actual.HostConfig?.Mounts;
      check(Array.isArray(mounts) && mounts.length === (row.worker!.proxyBirth === null ? 1 : 2));
      const workspaceMount = mounts.find((mount: unknown) => obj(mount).Target === "/workspace");
      check(workspaceMount?.Type === "volume" && workspaceMount.Source === docker.name("workspace", row.hash) && !workspaceMount.ReadOnly &&
        !obj(workspaceMount.VolumeOptions).NoCopy);
      if (row.worker!.proxyBirth !== null) {
        const ipcMount = mounts.find((mount: unknown) => obj(mount).Target === SANDBOX_IPC);
        check(ipcMount?.Type === "volume" && ipcMount.Source === docker.name("proxy-ipc") && ipcMount.ReadOnly === true && obj(ipcMount.VolumeOptions).NoCopy === true);
      }
    }
    if (actual !== undefined && row.worker?.proxyBirth !== null) await docker.proxy(row.worker!.proxyBirth);
    if (row.worker?.stage !== "created" && row.worker?.id !== null && row.worker?.id !== undefined) check(await docker.inspectContainer(row.worker.id) === undefined);
    const volume = await docker.workspace(row, actual?.Id);
    const consumers: string[] = await docker.consumers(docker.name("workspace", row.hash));
    await docker.pin();
    await engine.assertPinned();
    return { version: 1, identity, row, worker: actual === undefined ? null : { id: actual.Id, name: actual.Name.slice(1), running: actual.State.Running, restart: "no" },
      workspace: volume === undefined ? null : { name: volume.Name, birth: row.birth!, driver: "local", scope: "local", consumers } };
  } catch { refuse(); }
}

export async function stopSandboxWorker(engine: DockerEngine, identity: SandboxLedgerIdentity, row: SandboxSessionRow): Promise<SandboxSessionInspection> {
  const before = await inspectSandboxSession(engine, identity, row);
  if (before.worker === null || !before.worker.running) return before;
  check(row.worker?.stage === "created" && row.worker.id === before.worker.id);
  await engine.mutate(["stop", "--time", "10", before.worker.id]).catch(() => undefined);
  const after = await inspectSandboxSession(engine, identity, row);
  check(after.worker === null || after.worker.running === false);
  return after;
}

export async function removeSandboxWorker(engine: DockerEngine, identity: SandboxLedgerIdentity, row: SandboxSessionRow): Promise<SandboxSessionInspection> {
  const before = await inspectSandboxSession(engine, identity, row);
  if (before.worker === null) return before;
  check(row.worker?.stage === "created" && row.worker.id === before.worker.id && before.worker.running === false);
  await engine.mutate(["rm", before.worker.id]).catch(() => undefined);
  const after = await inspectSandboxSession(engine, identity, row);
  if (after.worker !== null) throw dockerFailure("CLEANUP_UNVERIFIED", "The recorded sandbox worker was not verified absent after removal.");
  return after;
}

export async function removeSandboxWorkspace(engine: DockerEngine, identity: SandboxLedgerIdentity, row: SandboxSessionRow): Promise<SandboxSessionInspection> {
  const before = await inspectSandboxSession(engine, identity, row);
  check(before.worker === null);
  if (before.workspace === null) return before;
  check(row.volume === "created" && row.birth === before.workspace.birth && before.workspace.consumers.length === 0);
  await engine.mutate(["volume", "rm", before.workspace.name]).catch(() => undefined);
  const after = await inspectSandboxSession(engine, identity, row);
  if (after.workspace !== null) throw dockerFailure("CLEANUP_UNVERIFIED", "The recorded sandbox workspace was not verified absent after removal.");
  return after;
}

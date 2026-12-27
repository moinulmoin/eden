import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { dockerInspectAbsent } from "./eve-docker-inspect.js";
import {
  eveDockerHostArgs,
  eveDockerProxyOptOut,
  IMAGE_ID_PATTERN,
  pinnedEveDockerEnvironment,
} from "./eve-packaging.js";
import type { EveGenerationStateWriter } from "./eve-target-state.js";

const execFileAsync = promisify(execFile);
const DOCKER_ID = /^[a-f0-9]{64}$/u;
const ENGINE_ID = /^[a-zA-Z0-9:_-]{8,128}$/u;
const NONCE = /^[a-f0-9]{32}$/u;
const POSTGRES_IMAGE = "postgres:16";
export const EVE_DOCKER_HOST_GATEWAY = "host.docker.internal:host-gateway";
const BOOTSTRAP = "exec node /workspace/node_modules/@workflow/world-postgres/bin/setup.js >/dev/null 2>&1";
export const POSTGRES_PROOF = `
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const { realpathSync } = require("node:fs");
const { createRequire } = require("node:module");
const { Client } = createRequire(realpathSync(
  "/workspace/node_modules/@workflow/world-postgres/package.json"
))("pg");
const connectionString = process.env.WORKFLOW_POSTGRES_URL;
const client = () => new Client({
  connectionString, connectionTimeoutMillis: 5000, query_timeout: 5000,
});
const a = client(), b = client();
const nonce = randomBytes(16).toString("hex");
const first = "eden_probe_" + nonce + "_a", second = "eden_probe_" + nonce + "_b";
const exchange = async (receiver, sender, channel) => {
  const [[message]] = await Promise.all([
    once(receiver, "notification"),
    sender.query("SELECT pg_notify($1, $2)", [channel, nonce]),
  ]);
  if (message.channel !== channel || message.payload !== nonce) process.exit(1);
};
const timer = setTimeout(() => process.exit(1), 12000);
a.on("error", () => process.exit(1));
b.on("error", () => process.exit(1));
(async () => {
  await Promise.all([a.connect(), b.connect()]);
  const [left, right] = await Promise.all([a, b].map(c =>
    c.query("SELECT 1 AS value, pg_backend_pid() AS pid").then(result => result.rows[0])
  ));
  if (left?.value !== 1 || right?.value !== 1 || left.pid === right.pid) process.exit(1);
  await Promise.all([a.query("LISTEN " + first), b.query("LISTEN " + second)]);
  await exchange(a, b, first);
  await exchange(b, a, second);
  // Open conversations of the Eve version being replaced: no subagent, tool or timer runs, no schedule sessions.
  // Every check has passed here, so the optional count gets 2 seconds of its own and never fails the job.
  if (process.env.EDEN_EVE_FROM) {
    clearTimeout(timer);
    setTimeout(() => process.exit(0), 2000).unref();
    await a.query(
      "SELECT count(*) AS n FROM workflow.workflow_runs WHERE status IN ('pending', 'running') " +
      "AND attributes->>'$eve.type' = 'session' AND attributes->>'$eve.version' = $1 " +
      "AND attributes->>'$eve.trigger' IS DISTINCT FROM 'schedule'", [process.env.EDEN_EVE_FROM],
    ).then(({ rows }) => console.log(rows[0].n), () => {});
  }
  await Promise.all([a.end(), b.end()]);
  clearTimeout(timer);
})().catch(() => process.exit(1));
`;

type Docker = (
  args: readonly string[],
  options?: {
    readonly environment?: Readonly<Record<string, string>>;
    readonly timeout?: number;
  },
) => Promise<{ readonly stdout: string }>;

export interface EveDockerProbeEvidence {
  readonly engineId: string;
  readonly nonce: string;
  readonly writer: Pick<EveGenerationStateWriter, "writeEvidence">;
}

const PROBE_NETWORK = {
  "postgres-sidecar": "disposable-network",
  "boot-bootstrap": "disposable-network",
  "runtime-boot": "disposable-network",
  "connectivity": "connectivity-network",
  "migration": "migration-network",
  "port-allocation": "port-allocation-network",
} as const;
const ISOLATED_BRIDGE_OPTIONS = {
  "com.docker.network.bridge.gateway_mode_ipv4": "isolated",
  "com.docker.network.bridge.gateway_mode_ipv6": "isolated",
};
type ContainerRole = keyof typeof PROBE_NETWORK;
type NetworkRole = (typeof PROBE_NETWORK)[ContainerRole];
type ProbeRole = NetworkRole | ContainerRole;
export const PROBE_ROLES: readonly { readonly kind: "container" | "network"; readonly role: ProbeRole }[] = [
  ...(Object.keys(PROBE_NETWORK) as ContainerRole[]).map((role) => ({ kind: "container" as const, role })),
  ...[...new Set(Object.values(PROBE_NETWORK))].map((role) => ({ kind: "network" as const, role })),
];
type ProbeResource = {
  readonly name: string;
  readonly labels: Readonly<Record<string, string> & { "dev.eden.probe": string }>;
} & (
  | { readonly kind: "network"; readonly role: NetworkRole }
  | { readonly kind: "container"; readonly role: ContainerRole; readonly imageId: string; readonly networkId: string }
);

export class EveDockerPostgresError extends Error {
  readonly remediation: string;

  constructor(
    readonly code: "EVE_DOCKER_POSTGRES_UNAVAILABLE" | "WORLD_MIGRATION_FAILED" | "CLEANUP_UNVERIFIED" | "EVE_DOCKER_PORT_UNAVAILABLE",
    message: string,
    remediation?: string,
  ) {
    super(message);
    this.remediation = remediation ?? (code === "CLEANUP_UNVERIFIED"
      ? "Inspect only the exact Docker probe resources before retrying; no broad cleanup was attempted."
      : code === "EVE_DOCKER_PORT_UNAVAILABLE"
        ? "Check the selected Docker engine can publish an available IPv4 loopback port, then retry."
        : code === "WORLD_MIGRATION_FAILED"
          ? "Check that WORKFLOW_POSTGRES_URL is direct, reachable, and has schema migration privileges, then retry."
          : "Supply a direct, unpooled WORKFLOW_POSTGRES_URL reachable from the container and rerun preflight.");
  }
}

function pinnedDocker(socket: string, cwd: string): Docker {
  const host = eveDockerHostArgs(socket);
  const env = pinnedEveDockerEnvironment();
  return (args, options) => execFileAsync("docker", [...host, ...args], {
    cwd,
    env: { ...options?.environment, ...env },
    timeout: options?.timeout ?? 10_000,
    maxBuffer: 1024 * 1024,
  });
}

export const dockerProbeResourceName = (nonce: string, role: string) => `eden-eve-probe-${nonce}-${role}`;

function probeIdentity<Role extends ProbeRole>(evidence: EveDockerProbeEvidence, role: Role) {
  if (!NONCE.test(evidence.nonce) || !ENGINE_ID.test(evidence.engineId)) {
    throw new EveDockerPostgresError("CLEANUP_UNVERIFIED", "The Docker probe evidence did not identify its preparation or engine.");
  }
  return {
    role,
    name: dockerProbeResourceName(evidence.nonce, role),
    labels: {
      "dev.eden.manager": "eden",
      "dev.eden.schema": "1",
      "dev.eden.provider": "docker",
      "dev.eden.role": "probe",
      "dev.eden.probe": evidence.nonce,
      "dev.eden.probe-job": role,
    },
  };
}

function labelArgs(labels: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(labels).flatMap(([name, value]) => ["--label", `${name}=${value}`]);
}

function matchesEntries(actual: unknown, expected: Readonly<Record<string, string>>): boolean {
  return typeof actual === "object" && actual !== null &&
    Object.entries(expected).every(([key, value]) => (actual as Record<string, unknown>)[key] === value);
}

async function inspect(
  docker: Docker,
  kind: "container" | "network" | "image",
  reference: string,
  format: string,
): Promise<string | undefined> {
  try {
    return (await docker([kind, "inspect", "--format", format, reference])).stdout.trim();
  } catch (error: unknown) {
    if (dockerInspectAbsent(error, kind, reference)) return undefined;
    throw error;
  }
}

async function requireProbeNetwork(
  docker: Docker, network: string, evidence: EveDockerProbeEvidence, role: NetworkRole,
): Promise<void> {
  const resource = { ...probeIdentity(evidence, role), kind: "network" as const };
  if (!DOCKER_ID.test(network) || (await inspectProbe(docker, resource, network))?.id !== network ||
      (await inspectProbe(docker, resource, resource.name))?.id !== network) {
    throw new Error("Docker probe did not select its exact network.");
  }
}

async function assertProbeEngine(docker: Docker, engineId: string): Promise<void> {
  if ((await docker(["info", "--format", "{{.ID}}"])).stdout.trim() !== engineId) {
    throw new Error("Docker probe engine could not be proved.");
  }
}

async function inspectProbe(docker: Docker, resource: ProbeResource, reference: string) {
  if (resource.kind === "network") {
    const isolated = resource.role === "disposable-network";
    const details = await inspect(docker, "network", reference,
      '[{{json .Id}},{{json .Name}},{{json .Driver}},{{json .Scope}},{{json .Labels}},{{json .Internal}},{{json .Attachable}}' +
      (isolated ? ',{{json .Options}},{{json .EnableIPv4}},{{json .EnableIPv6}}]' : ']'));
    if (details === undefined) return undefined;
    const [id, name, driver, scope, labels, internal, attachable, options, ipv4, ipv6] = JSON.parse(details) as unknown[];
    if (typeof id !== "string" || !DOCKER_ID.test(id) || name !== resource.name ||
        driver !== "bridge" || scope !== "local" || internal !== isolated || attachable !== false ||
        !matchesEntries(labels, resource.labels) ||
        (isolated && (ipv4 !== true || ipv6 !== true || typeof options !== "object" || options === null ||
          Object.keys(options).length !== Object.keys(ISOLATED_BRIDGE_OPTIONS).length ||
          !matchesEntries(options, ISOLATED_BRIDGE_OPTIONS)))) {
      throw new Error("Docker probe network did not match its receipt.");
    }
    return { id, running: false };
  }
  const isolated = PROBE_NETWORK[resource.role] === "disposable-network";
  const details = await inspect(docker, "container", reference,
    '[{{json .Id}},{{json .Name}},{{json .Image}},{{json .HostConfig.NetworkMode}},{{json .Config.Labels}},{{json .HostConfig.RestartPolicy.Name}},{{json .State.Running}}' +
    (isolated ? ',{{json .NetworkSettings.Networks}},{{json .HostConfig.ExtraHosts}}]' : ']'));
  if (details === undefined) return undefined;
  const [id, name, image, network, labels, restart, running, networks, extraHosts] = JSON.parse(details) as unknown[];
  if (typeof id !== "string" || !DOCKER_ID.test(id) || name !== `/${resource.name}` ||
      image !== resource.imageId || network !== resource.networkId || !matchesEntries(labels, resource.labels) ||
      (restart !== "no" && restart !== "") || typeof running !== "boolean") {
    throw new Error("Docker probe container did not match its receipt.");
  }
  if (isolated) {
    const entries: [string, unknown][] | undefined = networks === null ? [] :
      typeof networks === "object" && !Array.isArray(networks) ? Object.entries(networks) : undefined;
    const [networkName, endpoint] = entries?.[0] ?? [];
    const endpointId = typeof endpoint === "object" && endpoint !== null && "NetworkID" in endpoint
      ? endpoint.NetworkID : undefined;
    const attached = entries?.length === 1 &&
      networkName === dockerProbeResourceName(resource.labels["dev.eden.probe"], "disposable-network") &&
      (endpointId === resource.networkId || (!running && endpointId === ""));
    if ((!attached && (running || entries?.length !== 0)) ||
        (extraHosts !== null && (!Array.isArray(extraHosts) || extraHosts.length !== 0))) {
      throw new Error("Docker probe container did not match its isolated network.");
    }
  }
  return { id, running };
}

function probeCleanupFailure(evidence: EveDockerProbeEvidence, resource: ProbeResource, id?: string) {
  const { kind, name, role } = resource;
  return new EveDockerPostgresError(
    "CLEANUP_UNVERIFIED",
    `Docker probe ${kind} ${name}${id === undefined ? "" : ` (ID ${id})`} could not be verified absent.`,
    `Select recorded Docker engine ${evidence.engineId}. Compare ${id === undefined ? name : `ID ${id}`} to probe-${role}-intent.json${id === undefined ? "" : ` and probe-${role}-created.json`}. ` +
      (id === undefined
        ? "If the exact name still exists, verify its recorded identity before stopping or removing it manually by full ID."
        : `After confirming the exact identity, ${kind === "container" ? `run docker container stop ${id} if running, then ` : ""}run docker ${kind} rm ${id}.`),
  );
}

function writeProbeReceipt(
  evidence: EveDockerProbeEvidence, resource: ProbeResource, status: "intent" | "created" | "removed", id?: string,
): Promise<void> {
  return evidence.writer.writeEvidence(`probe-${resource.role}-${status}.json`, `${JSON.stringify({
    schemaVersion: 1, target: "docker", engineId: evidence.engineId, nonce: evidence.nonce,
    ...resource, status, ...(id === undefined ? {} : { id }),
  }, null, 2)}\n`);
}

async function createProbeResource(
  docker: Docker, evidence: EveDockerProbeEvidence, resource: ProbeResource, create: () => Promise<{ readonly stdout: string }>,
): Promise<{ readonly id: string; remove(): Promise<void> }> {
  const { kind, name } = resource;
  let id: string | undefined;
  try {
    await writeProbeReceipt(evidence, resource, "intent");
    await assertProbeEngine(docker, evidence.engineId);
    if (await inspect(docker, kind, name, "{{.Id}}") !== undefined) {
      throw new Error("The Docker probe name was already in use.");
    }
    const receipt = (await create()).stdout.trim();
    if (!DOCKER_ID.test(receipt)) throw new Error("Docker probe did not return an immutable ID.");
    id = receipt;
    await writeProbeReceipt(evidence, resource, "created", id);
    if ((await inspectProbe(docker, resource, id))?.id !== id ||
        (await inspectProbe(docker, resource, name))?.id !== id) {
      throw new Error("Docker probe creation could not be proved.");
    }
    await assertProbeEngine(docker, evidence.engineId);
  } catch {
    throw probeCleanupFailure(evidence, resource, id);
  }
  const createdId = id;
  return {
    id: createdId,
    async remove() {
      try {
        await assertProbeEngine(docker, evidence.engineId);
        const found = await inspectProbe(docker, resource, createdId);
        if (found !== undefined) {
          if (found.id !== createdId || (await inspectProbe(docker, resource, name))?.id !== createdId) {
            throw new Error("The exact Docker probe could not be proved.");
          }
          if (found.running) {
            await docker(["container", "stop", "--time", "5", createdId]).catch(() => undefined);
            const stopped = await inspectProbe(docker, resource, createdId);
            if (stopped?.id !== createdId || stopped.running) throw new Error("Docker probe could not be proved stopped.");
          }
          await assertProbeEngine(docker, evidence.engineId);
          await docker([kind, "rm", createdId]).catch(() => undefined);
        }
        if (await inspect(docker, kind, createdId, "{{.Id}}") !== undefined ||
            await inspect(docker, kind, name, "{{.Id}}") !== undefined) {
          throw new Error("Docker probe removal could not be proved.");
        }
        await assertProbeEngine(docker, evidence.engineId);
        await writeProbeReceipt(evidence, resource, "removed", createdId);
      } catch {
        throw probeCleanupFailure(evidence, resource, createdId);
      }
    },
  };
}

export async function createEveDockerProbeContainer(
  docker: Docker,
  network: string,
  imageId: string,
  evidence: EveDockerProbeEvidence,
  role: ContainerRole,
  args: readonly string[],
  command: readonly string[] = [],
  environment?: Readonly<Record<string, string>>,
): Promise<{ readonly id: string; remove(): Promise<void> }> {
  if (!IMAGE_ID_PATTERN.test(imageId)) throw new Error("Docker probe image is not immutable.");
  await requireProbeNetwork(docker, network, evidence, PROBE_NETWORK[role]);
  const resource = { ...probeIdentity(evidence, role), kind: "container" as const, imageId, networkId: network };
  return createProbeResource(docker, evidence, resource, () =>
    docker([
      "create", "--name", resource.name, "--network", network, "--log-driver", "none", "--restart", "no",
      ...labelArgs(resource.labels), ...eveDockerProxyOptOut, ...args,
      ...Object.keys(environment ?? {}).flatMap((key) => ["--env", key]),
      imageId, ...command,
    ], environment === undefined ? {} : { environment }));
}

async function withProbeNetwork<T>(
  docker: Docker, evidence: EveDockerProbeEvidence, role: NetworkRole, action: (network: string) => Promise<T>,
): Promise<T> {
  const resource = { ...probeIdentity(evidence, role), kind: "network" as const };
  const network = await createProbeResource(docker, evidence, resource, () =>
    docker([
      "network", "create", "--driver", "bridge", "--scope", "local",
      ...(role === "disposable-network"
        ? ["--internal", "--ipv4", "--ipv6",
          ...Object.entries(ISOLATED_BRIDGE_OPTIONS).flatMap(([key, value]) => ["--opt", `${key}=${value}`])]
        : []),
      ...labelArgs(resource.labels), resource.name,
    ]));
  let childCleanupFailed = false;
  try {
    return await action(network.id);
  } catch (error: unknown) {
    childCleanupFailed = typeof error === "object" && error !== null &&
      "code" in error && error.code === "CLEANUP_UNVERIFIED";
    throw error;
  } finally {
    await network.remove().catch((error: unknown) => {
      if (!childCleanupFailed) throw error;
    });
  }
}

export async function withEveDockerPostgresProbe<T>(
  socket: string,
  host: string,
  evidence: EveDockerProbeEvidence,
  action: (probe: { readonly network: string; readonly postgresUrl: string }) => Promise<T>,
): Promise<T> {
  const docker = pinnedDocker(socket, host);
  const password = randomBytes(24).toString("hex");
  return withProbeNetwork(docker, evidence, "disposable-network", async (network) => {
    let postgres: Awaited<ReturnType<typeof createEveDockerProbeContainer>> | undefined;
    try {
      try {
        let image = await inspect(docker, "image", POSTGRES_IMAGE, "{{.Id}}");
        if (image === undefined) {
          await assertProbeEngine(docker, evidence.engineId);
          await docker(["image", "pull", POSTGRES_IMAGE], { timeout: 120_000 });
          image = await inspect(docker, "image", POSTGRES_IMAGE, "{{.Id}}");
        }
        if (image === undefined) throw new Error("Disposable Postgres image was not found.");
        postgres = await createEveDockerProbeContainer(docker, network, image, evidence, "postgres-sidecar", [
          "--network-alias", "eden-postgres",
          "--mount", "type=tmpfs,target=/var/lib/postgresql/data",
        ], [], { POSTGRES_USER: "eden", POSTGRES_PASSWORD: password, POSTGRES_DB: "eden" });
        await docker(["start", postgres.id]);
        const deadline = Date.now() + 30_000;
        for (;;) {
          const ready = await docker([
            "exec", postgres.id, "sh", "-ceu",
            'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -w -h 127.0.0.1 -U eden -d eden -qtAX -c "SELECT 1"',
          ], { timeout: 2000 }).then((result) => result.stdout.trim() === "1", () => false);
          if (ready) break;
          if (Date.now() >= deadline) throw new Error("Disposable Postgres did not become ready.");
          await delay(250);
        }
      } catch (error: unknown) {
        if (error instanceof EveDockerPostgresError) throw error;
        throw new EveDockerPostgresError(
          "EVE_DOCKER_POSTGRES_UNAVAILABLE",
          "The disposable Postgres sidecar could not be started and proved ready on the probe network.",
        );
      }
      return await action({ network, postgresUrl: `postgres://eden:${password}@eden-postgres:5432/eden` });
    } finally {
      await postgres?.remove();
    }
  });
}

async function runPostgresJob(
  docker: Docker,
  imageId: string,
  network: string,
  connectionString: string,
  evidence: EveDockerProbeEvidence,
  role: "connectivity" | "migration" | "boot-bootstrap",
  countFrom?: string,
): Promise<string> {
  const bootstrap = role !== "connectivity";
  let container: Awaited<ReturnType<typeof createEveDockerProbeContainer>> | undefined;
  try {
    const parsed = new URL(connectionString);
    if (!["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.hostname.length === 0) {
      throw new Error("Postgres URL was not a direct TCP URL.");
    }
    container = await createEveDockerProbeContainer(docker, network, imageId, evidence, role, [
      "--entrypoint", bootstrap ? "sh" : "node",
      ...(role === "boot-bootstrap" ? [] : ["--add-host", EVE_DOCKER_HOST_GATEWAY]),
    ],
      bootstrap ? ["-ceu", BOOTSTRAP] : ["-e", POSTGRES_PROOF],
      { WORKFLOW_POSTGRES_URL: connectionString, ...(countFrom === undefined ? {} : { EDEN_EVE_FROM: countFrom }) });
    const { stdout } = await docker(["start", "--attach", container.id], { timeout: bootstrap ? 120_000 : 20_000 });
    const status = (await docker([
      "container", "inspect", "--format", "{{.Id}} {{.State.Status}} {{.State.ExitCode}}", container.id,
    ])).stdout.trim();
    if (status !== `${container.id} exited 0`) throw new Error("The Postgres job did not exit successfully.");
    return stdout;
  } catch (error: unknown) {
    if (error instanceof EveDockerPostgresError) throw error;
    throw new EveDockerPostgresError(
      bootstrap ? "WORLD_MIGRATION_FAILED" : "EVE_DOCKER_POSTGRES_UNAVAILABLE",
      bootstrap
        ? "The Postgres World schema bootstrap did not complete inside the immutable Eve image."
        : "The Postgres connection or LISTEN/NOTIFY round-trip failed from the immutable Eve image.",
    );
  } finally {
    await container?.remove();
  }
}

export async function verifyEveDockerPostgres(
  socket: string, cwd: string, imageId: string, evidence: EveDockerProbeEvidence, connectionString: string,
  countFrom?: string,
): Promise<number | undefined> {
  const docker = pinnedDocker(socket, cwd);
  const counted = await withProbeNetwork(docker, evidence, "connectivity-network", (network) =>
    runPostgresJob(docker, imageId, network, connectionString, evidence, "connectivity", countFrom));
  return /^\d+$/u.test(counted.trim()) ? Number(counted) : undefined;
}

export async function bootstrapEveDockerPostgres(
  socket: string, cwd: string, imageId: string, evidence: EveDockerProbeEvidence, connectionString: string,
): Promise<void> {
  const docker = pinnedDocker(socket, cwd);
  await withProbeNetwork(docker, evidence, "migration-network", (network) =>
    runPostgresJob(docker, imageId, network, connectionString, evidence, "migration"));
}

export async function bootstrapEveDockerPostgresProbe(
  docker: Docker, imageId: string, network: string, connectionString: string, evidence: EveDockerProbeEvidence,
): Promise<void> {
  if (!/^postgres:\/\/eden:[a-f0-9]{48}@eden-postgres:5432\/eden$/u.test(connectionString)) {
    throw new EveDockerPostgresError("WORLD_MIGRATION_FAILED", "The runtime boot did not receive a disposable Postgres URL.");
  }
  await runPostgresJob(docker, imageId, network, connectionString, evidence, "boot-bootstrap");
}

export async function allocateEveDockerLoopbackPort(
  socket: string, cwd: string, imageId: string, evidence: EveDockerProbeEvidence,
): Promise<number> {
  const docker = pinnedDocker(socket, cwd);
  try {
    return await withProbeNetwork(docker, evidence, "port-allocation-network", async (network) => {
      const container = await createEveDockerProbeContainer(docker, network, imageId, evidence, "port-allocation",
        ["--init", "--publish", "127.0.0.1::8080", "--entrypoint", "/bin/sleep"], ["30"]);
      try {
        await docker(["start", container.id]);
        const details = await inspect(docker, "container", container.id,
          '[{{json .Id}},{{json .State.Running}},{{json .NetworkSettings.Ports}}]');
        const [id, running, ports] = JSON.parse(details ?? "[]") as unknown[];
        if (id !== container.id || running !== true || typeof ports !== "object" || ports === null ||
            !("8080/tcp" in ports) || Object.keys(ports).length !== 1) {
          throw new Error("Docker did not report the exact loopback port.");
        }
        const list: unknown = ports["8080/tcp"];
        if (!Array.isArray(list) || list.length !== 1) throw new Error("Docker reported an unexpected binding count.");
        const binding: unknown = list[0];
        if (typeof binding !== "object" || binding === null || !("HostIp" in binding) || binding.HostIp !== "127.0.0.1" ||
            !("HostPort" in binding) || typeof binding.HostPort !== "string" || !/^[1-9][0-9]{0,4}$/u.test(binding.HostPort) ||
            Number(binding.HostPort) > 65_535) {
          throw new Error("Docker did not report an exact IPv4 loopback binding.");
        }
        await assertProbeEngine(docker, evidence.engineId);
        return Number(binding.HostPort);
      } finally {
        await container.remove();
      }
    });
  } catch (error: unknown) {
    if (error instanceof EveDockerPostgresError) throw error;
    throw new EveDockerPostgresError("EVE_DOCKER_PORT_UNAVAILABLE", "Docker did not prove an assigned IPv4 loopback port.");
  }
}

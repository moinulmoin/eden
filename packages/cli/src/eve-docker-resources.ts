import { setTimeout as delay } from "node:timers/promises";

import {
  DOCKER_IMAGE_ID,
  DOCKER_OBJECT_ID,
  DOCKER_PORT,
  DOCKER_SESSIONS,
  dockerFailure,
  unproven,
  type DockerEngine,
} from "./eve-docker-engine.js";
import { EVE_DOCKER_HOST_GATEWAY } from "./eve-docker-postgres.js";
import { DOCKER_SOCKET_MOUNT } from "./eve-docker-sandbox.js";
import { eveDockerProxyOptOut } from "./eve-packaging.js";
import {
  dockerApplyProbeReferences,
  dockerEvidence,
  dockerLabels,
  dockerReservationName,
  dockerTargetKey,
  fieldMatches,
  ownsPort,
  type DockerHistory,
  type DockerIdentity,
  type DockerIntent,
  type DockerRecord,
  type DockerSelector,
} from "./eve-docker-state.js";
import type { EveGenerationStateWriter } from "./eve-target-state.js";
import { healthReady } from "./eve-runtime-image.js";

type Labels = Readonly<Record<string, string>>;
type Bindings = Record<string, readonly { readonly HostIp: string; readonly HostPort: string }[] | null>;
type ContainerInspect = [
  id: string,
  name: string,
  image: string,
  labels: Labels | null,
  running: boolean,
  restart: string,
  mounts: readonly {
    readonly Type: string;
    readonly Name: string;
    readonly Driver: string;
    readonly Destination: string;
    readonly RW: boolean;
  }[],
  networkMode: string,
  networks: Record<string, { readonly NetworkID: string }> | null,
  requestedPorts: Bindings | null,
  actualPorts: Bindings | null,
  privileged: boolean,
  devices: unknown[] | null,
  deviceRequests: unknown[] | null,
  pidMode: string,
  entrypoint: readonly string[] | null,
];

const CONTAINER_FIELDS = [
  "Id", "Name", "Image", "Config.Labels", "State.Running", "HostConfig.RestartPolicy.Name",
  "Mounts", "HostConfig.NetworkMode", "NetworkSettings.Networks", "HostConfig.PortBindings",
  "NetworkSettings.Ports", "HostConfig.Privileged", "HostConfig.Devices", "HostConfig.DeviceRequests",
  "HostConfig.PidMode", "Config.Entrypoint",
] as const;

const DATABASE_LABEL = "dev.eden.database";

const sameLabels = (expected: Labels, actual: Labels | null) =>
  actual !== null && Object.entries(expected).every(([key, value]) => actual[key] === value) &&
  Object.keys(actual).every((key) => !key.startsWith("dev.eden.") || Object.hasOwn(expected, key));

function consistentBinding(bindings: Bindings | null, port: number): boolean {
  if (bindings === null || Object.keys(bindings).length !== 1) return false;
  const values = bindings[DOCKER_PORT];
  const value = values?.[0];
  return values?.length === 1 && value?.HostIp === "127.0.0.1" &&
    value.HostPort === String(port);
}

function servingPort(bindings: Bindings | null): number | undefined {
  const port = Number(bindings?.[DOCKER_PORT]?.[0]?.HostPort);
  return ownsPort(port) && consistentBinding(bindings, port) ? port : undefined;
}

const byContainer = (engine: DockerEngine, id: string) => engine.inspect<ContainerInspect>("container", id, CONTAINER_FIELDS);

const serviceLabels = (intent: DockerIntent): Labels => ({
  ...dockerLabels(intent, "service"),
  [DATABASE_LABEL]: intent.databaseFingerprint,
  "dev.eden.generation": intent.generationId,
  "dev.eden.release": intent.releaseId,
});

const volumeLabels = (intent: DockerIntent): Labels => ({
  ...dockerLabels(intent, "sessions"),
  "dev.eden.birth": intent.volumeBirth,
});

const labelArgs = (labels: Labels) => Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);

export async function inspectService(engine: DockerEngine, record: DockerRecord) {
  const { intent, containerId, networkId } = record;
  const named = await byContainer(engine, intent.containerName);
  const container = containerId === undefined ? undefined : await byContainer(engine, containerId);
  if (named === undefined && container === undefined) return undefined;
  if (container === undefined || named?.[0] !== containerId || networkId === undefined) {
    return unproven("A service name does not identify its recorded Docker container ID.");
  }
  const [id, name, image, labels, running, restart, mounts, networkMode, networks, requested, actual, privileged, devices, deviceRequests, pid, entrypoint] = container;
  const mount = mounts?.find((item) => item.Type === "volume");
  const socket = mounts?.find((item) => item.Destination === "/var/run/docker.sock");
  const sandbox = intent.sandbox !== undefined;
  const port = servingPort(actual);
  const attached = networks?.[intent.networkName]?.NetworkID;
  const networkCount = Object.keys(networks ?? {}).length;
  const expectedNetwork = networkCount === 1 && (attached === networkId || (!running && attached === ""));
  if (
    id !== containerId || name !== `/${intent.containerName}` || image !== intent.imageId || !sameLabels(serviceLabels(intent), labels) ||
    !["no", "unless-stopped", ""].includes(restart) ||
    mounts?.length !== (sandbox ? 2 : 1) || (sandbox && socket?.Type !== "bind") || mount?.Type !== "volume" || mount.Name !== intent.volumeName || mount.Driver !== "local" ||
    mount.Destination !== DOCKER_SESSIONS || mount.RW !== true ||
    networkMode !== networkId ||
    (!expectedNetwork && (running || networkCount !== 0)) ||
    !consistentBinding(requested, intent.requestedPort) ||
    (running && port !== intent.requestedPort) ||
    privileged !== false || (devices?.length ?? 0) !== 0 || (deviceRequests?.length ?? 0) !== 0 || pid !== "" ||
    JSON.stringify(entrypoint) !== JSON.stringify(["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"])
  ) {
    return unproven("The Docker service no longer proves its recorded labels, image, sole session mount, private network, and loopback binding.");
  }
  if (record.destroyed) return unproven("A Docker service name or ID reappeared after verified destruction.");
  return { id, running, restart, port };
}

export async function inspectVolume(engine: DockerEngine, record: DockerRecord): Promise<boolean> {
  const { intent } = record;
  const found = await engine.inspect<[string, string, string, Labels | null, Record<string, unknown> | null]>(
    "volume", intent.volumeName, ["Name", "Driver", "Scope", "Labels", "Options"],
  );
  if (found === undefined) return false;
  const [name, driver, scope, labels, options] = found;
  if (
    !record.volumeCreated || record.destroyed || name !== intent.volumeName ||
    driver !== "local" || scope !== "local" || Object.keys(options ?? {}).length !== 0 ||
    !sameLabels(volumeLabels(intent), labels)
  ) return unproven("The exact local volume and its recorded creation nonce could not be proved.");
  return true;
}

type NetworkInspect = [
  id: string,
  name: string,
  driver: string,
  scope: string,
  internal: boolean,
  attachable: boolean,
  labels: Labels | null,
  containers: Record<string, unknown> | null,
];

export async function inspectNetwork(engine: DockerEngine, record: DockerRecord, allowedIds: ReadonlySet<string>): Promise<boolean> {
  const { intent, networkId } = record;
  const fields = ["Id", "Name", "Driver", "Scope", "Internal", "Attachable", "Labels", "Containers"];
  const named = await engine.inspect<NetworkInspect>("network", intent.networkName, fields);
  const found = networkId === undefined ? undefined : await engine.inspect<NetworkInspect>("network", networkId, fields);
  if (named === undefined && found === undefined) return false;
  if (found === undefined || named?.[0] !== networkId || record.destroyed) {
    return unproven("The private network name does not identify its recorded Docker network ID.");
  }
  const [id, name, driver, scope, internal, attachable, labels, containers] = found;
  if (
    id !== networkId || name !== intent.networkName || driver !== "bridge" || scope !== "local" ||
    internal !== false || attachable !== false || !sameLabels(dockerLabels(intent, "network"), labels) ||
    Object.keys(containers ?? {}).some((id) => !allowedIds.has(id))
  ) return unproven("The Docker network or its peers do not match the target's private network record.");
  return true;
}

function splitLines(stdout: string): string[] {
  return stdout === "" ? [] : stdout.split("\n");
}

async function listConsumers(engine: DockerEngine, filter: string): Promise<readonly string[]> {
  return splitLines(await engine.read(["ps", "--all", "--no-trunc", "--filter", filter, "--format", "{{.ID}}"]));
}

export async function proveDockerDatabaseAvailable(
  engine: DockerEngine,
  selector: DockerSelector,
  projectId: string,
  fingerprint: string,
): Promise<void> {
  await engine.assertPinned();
  const ids = splitLines(await engine.read([
    "ps", "--all", "--no-trunc",
    "--filter", "label=dev.eden.manager=eden", "--filter", "label=dev.eden.schema=1",
    "--filter", "label=dev.eden.provider=docker", "--filter", "label=dev.eden.role=service",
    "--filter", `label=${DATABASE_LABEL}=${fingerprint}`, "--format", "{{.ID}}",
  ]));
  for (const id of ids) {
    if (!DOCKER_OBJECT_ID.test(id)) unproven("Docker did not return an exact service ID for the database check.");
    const found = await engine.inspect<[string, Labels | null]>("container", id, ["Id", "Config.Labels"]);
    if (found === undefined) continue;
    const [actual, labels] = found;
    if (actual !== id || labels?.[DATABASE_LABEL] !== fingerprint ||
      labels["dev.eden.manager"] !== "eden" || labels["dev.eden.schema"] !== "1" ||
      labels["dev.eden.provider"] !== "docker" || labels["dev.eden.role"] !== "service") {
      unproven("Docker did not prove exact service attribution for the database check.");
    }
    if (labels["dev.eden.project"] !== projectId || labels["dev.eden.environment"] !== selector.environment ||
      labels["dev.eden.name"] !== selector.name) {
      await engine.assertPinned();
      throw dockerFailure("EVE_DOCKER_DATABASE_SHARED", "An Eden Docker service for another target records the same Postgres database.");
    }
  }
  await engine.assertPinned();
}

export async function proveConsumers(engine: DockerEngine, record: DockerRecord, allowed: ReadonlySet<string>) {
  const { intent, networkId } = record;
  const ids = [
    ...await listConsumers(engine, `volume=${intent.volumeName}`),
    ...(networkId === undefined ? [] : await listConsumers(engine, `network=${networkId}`)),
  ];
  if (ids.some((id) => !allowed.has(id))) {
    unproven("The Docker network or volume has a consumer that Eden did not record; no deletion was attempted.");
  }
}

export async function proveInventory(
  engine: DockerEngine,
  selector: DockerSelector,
  history: DockerHistory,
  reservationId?: string,
) {
  await engine.assertPinned();
  const selectors = [
    "--filter", "label=dev.eden.provider=docker",
    "--filter", `label=dev.eden.environment=${selector.environment}`,
    "--filter", `label=dev.eden.name=${selector.name}`,
  ];
  const observedReservation = await byContainer(engine, dockerReservationName(dockerTargetKey(selector.environment, selector.name)));
  if (reservationId !== undefined && observedReservation?.[0] !== reservationId) {
    unproven("The expected daemon-wide reservation was not verified by exact ID.");
  }
  const ids = new Set(history.records.flatMap((r) => r.containerId === undefined ? [] : [r.containerId]));
  if (observedReservation !== undefined) ids.add(observedReservation[0]);
  const names = new Set(history.records.map((r) => r.intent.volumeName));
  const networks = new Set(history.records.flatMap((r) => r.networkId === undefined ? [] : [r.networkId]));
  for (const [command, args, expected] of [
    ["ps", ["--all", "--no-trunc", ...selectors, "--format", "{{.ID}}"], ids],
    ["volume", ["ls", ...selectors, "--format", "{{.Name}}"], names],
    ["network", ["ls", "--no-trunc", ...selectors, "--format", "{{.ID}}"], networks],
  ] as const) {
    if (splitLines(await engine.read([command, ...args])).some((value) => !expected.has(value))) {
      unproven("Docker reports an unrecorded resource for this exact target selector.");
    }
  }
  const containers = new Map<string, NonNullable<Awaited<ReturnType<typeof inspectService>>>>();
  for (const record of history.records) {
    for (const { kind, name, id } of await dockerApplyProbeReferences(record)) {
      if (await engine.inspect(kind, name, ["Id"]) !== undefined ||
          (id !== undefined && await engine.inspect(kind, id, ["Id"]) !== undefined)) {
        unproven("A journaled Docker Postgres probe still exists. Confirm its exact receipts and absence before retrying.");
      }
    }
    const container = await inspectService(engine, record);
    if (container !== undefined) containers.set(container.id, container);
    await inspectVolume(engine, record);
    await inspectNetwork(engine, record, ids);
    await proveConsumers(engine, record, ids);
  }
  await engine.assertPinned();
  if (reservationId === undefined && observedReservation !== undefined) {
    throw dockerFailure("EVE_DEPLOY_BUSY", "A Docker mutation reservation already exists for this selector.",
      "Inspect the exact reservation and preserve its evidence. Never steal a running or stale reservation.");
  }
  return containers;
}

export async function reserveDockerTarget(
  engine: DockerEngine,
  identity: DockerIdentity,
  mutationNonce: string,
  anchorImage: string,
  evidence: EveGenerationStateWriter,
): Promise<{ readonly id: string; release(): Promise<void> }> {
  const name = dockerReservationName(dockerTargetKey(identity.environment, identity.name));
  const labels = {
    ...dockerLabels(identity, "reservation"),
    "dev.eden.reservation": mutationNonce,
  };
  const found = await byContainer(engine, name);
  if (found !== undefined) {
    throw dockerFailure("EVE_DEPLOY_BUSY", "A Docker mutation reservation already exists for this selector.",
      "Inspect the exact reservation and preserve its evidence. Never steal a running or stale reservation.");
  }
  const id = await engine.mutate([
    "create", "--name", name, "--network", "none", "--restart", "no", "--entrypoint", "/bin/false",
    ...labelArgs(labels), ...eveDockerProxyOptOut, anchorImage,
  ]);
  const verify = async () => {
    const actual = await byContainer(engine, name);
    if (
      !fieldMatches(id, DOCKER_OBJECT_ID) || actual?.[0] !== id || actual[1] !== `/${name}` ||
      actual[2] !== anchorImage || !sameLabels(labels, actual[3]) || actual[4] !== false ||
      actual[5] !== "no" || (actual[6]?.length ?? 0) !== 0 || actual[7] !== "none" ||
      actual[11] !== false || JSON.stringify(actual[15]) !== '["/bin/false"]'
    ) unproven("The Docker mutation reservation was not proved by exact ID and nonce.");
  };
  const release = async () => {
    await verify();
    await engine.mutate(["rm", id]);
    if (await byContainer(engine, id) !== undefined) {
      throw dockerFailure("CLEANUP_UNVERIFIED", "The exact Docker mutation reservation was not verified absent.");
    }
  };
  await verify();
  try {
    await dockerEvidence(evidence, "reservation", { id, name, nonce: mutationNonce, imageId: anchorImage });
  } catch (error: unknown) {
    await release();
    throw error;
  }
  return { id, release };
}

/** Creates the private network and volume, or records the ones an interrupted first deploy left. */
export async function createDockerDependencies(
  engine: DockerEngine, record: DockerRecord, writer: EveGenerationStateWriter, peers: ReadonlySet<string>,
) {
  const { intent } = record;
  let { networkId } = record;
  if (!record.volumeCreated && await inspectVolume(engine, record)) unproven("A fresh Docker generation cannot adopt an existing volume.");
  if (networkId === undefined) {
    if (await inspectNetwork(engine, record, new Set())) unproven("A fresh Docker generation cannot adopt an existing network.");
    networkId = await engine.mutate([
      "network", "create", "--driver", "bridge", "--scope", "local",
      ...labelArgs(dockerLabels(intent, "network")), intent.networkName,
    ]);
    if (!fieldMatches(networkId, DOCKER_OBJECT_ID)) unproven("Docker did not return the created private network's exact ID.");
  }
  await dockerEvidence(writer, "network", { id: networkId, name: intent.networkName });
  if (!(await inspectNetwork(engine, { ...record, networkId }, peers))) unproven("The recorded private Docker network did not exist after create.");
  if (!record.volumeCreated) {
    const name = await engine.mutate([
      "volume", "create", "--driver", "local", ...labelArgs(volumeLabels(intent)), intent.volumeName,
    ]);
    if (name !== intent.volumeName) unproven("Docker did not return the created volume's exact name.");
  }
  await dockerEvidence(writer, "volume", { name: intent.volumeName, birth: intent.volumeBirth });
  if (!(await inspectVolume(engine, { ...record, volumeCreated: true }))) unproven("The recorded Docker sessions volume did not exist after create.");
  return networkId;
}

export async function createDockerService(
  engine: DockerEngine,
  record: DockerRecord,
  values: Readonly<Record<string, string>>,
  writer: EveGenerationStateWriter,
): Promise<string> {
  const { intent, networkId } = record;
  if (networkId === undefined || await byContainer(engine, intent.containerName) !== undefined) {
    unproven("The replacement container name or network was not available for an exact create.");
  }
  const id = await engine.mutate([
    "create", "--platform", "linux/amd64", "--name", intent.containerName, "--restart", "no", "--stop-timeout", "30",
    "--network", networkId, "--add-host", EVE_DOCKER_HOST_GATEWAY,
    "--publish", `127.0.0.1:${intent.requestedPort}:8080`,
    "--mount", `type=volume,src=${intent.volumeName},dst=${DOCKER_SESSIONS}`,
    ...(intent.sandbox === undefined ? [] : ["--mount", DOCKER_SOCKET_MOUNT, "--env", `EDEN_SANDBOX_ID=${intent.instance}`]),
    ...labelArgs(serviceLabels(intent)),
    ...eveDockerProxyOptOut,
    ...Object.keys(values).sort().flatMap((name) => ["--env", name]),
    intent.imageId,
  ], values);
  if (!fieldMatches(id, DOCKER_OBJECT_ID)) unproven("Docker did not confirm the replacement container's exact ID.");
  await dockerEvidence(writer, "container", { id, name: intent.containerName });
  if (!(await inspectService(engine, { ...record, containerId: id }))) unproven("Docker did not return the recorded service after create.");
  return id;
}

export async function stopDockerService(engine: DockerEngine, record: DockerRecord): Promise<void> {
  const service = await inspectService(engine, record);
  if (service === undefined) return;
  if (service.restart !== "no" && service.restart !== "") {
    await engine.mutate(["update", "--restart", "no", service.id]);
  }
  const disabled = await inspectService(engine, record);
  if (disabled === undefined || !["no", ""].includes(disabled.restart)) {
    unproven("Docker did not prove that the exact service cannot restart automatically.");
  }
  if (disabled.running) await engine.mutate(["stop", disabled.id]);
  const stopped = await inspectService(engine, record);
  if (stopped === undefined || stopped.running || !["no", ""].includes(stopped.restart)) {
    unproven("Docker did not prove that the exact service stopped with automatic restart disabled.");
  }
}

export async function removeDockerService(engine: DockerEngine, record: DockerRecord): Promise<void> {
  const service = await inspectService(engine, record);
  if (service === undefined) return;
  await stopDockerService(engine, record);
  const stopped = await inspectService(engine, record);
  if (stopped === undefined || stopped.running) unproven("The exact stopped Docker service could not be re-read before delete.");
  await engine.mutate(["rm", stopped.id]);
  if (await inspectService(engine, record) !== undefined) {
    throw dockerFailure("CLEANUP_UNVERIFIED", "The recorded Docker service was not verified absent.");
  }
}

export async function proveDockerHealth(origin: string): Promise<void> {
  const deadline = performance.now() + 45_000;
  do {
    const response = await fetch(`${origin}/eve/v1/health`, {
      redirect: "error", signal: AbortSignal.timeout(1_000),
    }).catch(() => undefined);
    if (response?.ok && healthReady(await response.json().catch(() => undefined))) return;
    await delay(250);
  } while (performance.now() < deadline);
  throw dockerFailure("EVE_HEALTH_FAILED", "The exact Docker service did not become ready at its recorded loopback endpoint.");
}

export interface DockerRetainedImage {
  readonly id: string;
  readonly reason: "shared" | "in-use" | "ownership-unproven" | "removal-unverified";
}

export async function retireDockerImage(engine: DockerEngine, record: DockerRecord, remove = true): Promise<DockerRetainedImage | undefined> {
  const { imageId, generationId } = record.intent;
  const inspect = () => engine.inspect<[string, Labels | null, string[] | null, string[] | null]>(
    "image", imageId, ["Id", "Config.Labels", "RepoTags", "RepoDigests"],
  );
  try {
    if (!DOCKER_IMAGE_ID.test(imageId)) return { id: imageId, reason: "ownership-unproven" };
    const image = await inspect();
    if (image === undefined) return undefined;
    if (image[0] !== imageId || image[1]?.["eden.eve.generation"] !== generationId) {
      return { id: imageId, reason: "ownership-unproven" };
    }
    if ((image[2]?.length ?? 0) > 0 || (image[3]?.length ?? 0) > 0) return { id: imageId, reason: "shared" };
    if ((await listConsumers(engine, `ancestor=${imageId}`)).length > 0) return { id: imageId, reason: "in-use" };
    if (!remove) return { id: imageId, reason: "removal-unverified" };
    await engine.mutate(["image", "rm", "--no-prune", imageId]);
    return await inspect() === undefined ? undefined : { id: imageId, reason: "removal-unverified" };
  } catch {
    return { id: imageId, reason: "removal-unverified" };
  }
}

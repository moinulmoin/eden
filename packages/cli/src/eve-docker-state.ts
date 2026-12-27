import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { EveCliEnvironment, EveCliExecutionRequest } from "./eve.js";
import { DOCKER_IMAGE_ID, DOCKER_OBJECT_ID, DOCKER_SESSIONS, dockerFailure, unproven } from "./eve-docker-engine.js";
import { dockerProbeResourceName, PROBE_ROLES } from "./eve-docker-postgres.js";
import {
  eveGenerationStateWriter,
  eveTargetFoldersLocal,
  readEveTargetGeneration,
  readEveTargetPointer,
  type EveGenerationStateWriter,
  type EveTargetStateLayout,
} from "./eve-target-state.js";

const NONCE = /^[a-f0-9]{32}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const GENERATION = /^docker-[a-f0-9]{32}$/u;
const TRANSIENT_GENERATION = /^preflight-[a-f0-9-]{36}$/u;

export const nonce = () => randomUUID().replaceAll("-", "");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const dockerProjectId = (projectRoot: string) => hash(projectRoot);
export const dockerTargetKey = (environment: EveCliEnvironment, name: string) => hash(`${environment}\n${name}`).slice(0, 24);
export const dockerReservationName = (key: string) => `eden-docker-lock-${key}`;

export type DockerSelector = Pick<EveCliExecutionRequest, "projectRoot" | "environment" | "name">;

export function dockerLayout({ projectRoot, environment, name }: DockerSelector): EveTargetStateLayout {
  const artifactRoot = join(projectRoot, ".eden");
  const deploymentRoot = join(artifactRoot, "eve-deploy", "providers", "docker");
  const pointerKey = `${environment}-${name}`;
  const targetRoot = join(deploymentRoot, "targets", pointerKey);
  return { artifactRoot, deploymentRoot, targetRoot, pointerKey, lockRoot: join(deploymentRoot, "locks"), generationsRoot: join(targetRoot, "generations") };
}

export interface DockerIdentity {
  readonly projectId: string;
  readonly environment: EveCliEnvironment;
  readonly name: string;
  readonly instance: string;
}

export interface DockerIntent extends DockerIdentity {
  readonly schemaVersion: 1;
  readonly target: "docker";
  readonly status: "intent";
  readonly engineId: string;
  readonly generationId: string;
  readonly releaseId: string;
  readonly reservationNonce: string;
  readonly sourceDigest: string;
  readonly outputDigest: string;
  readonly eveVersion: string;
  readonly workflowWorld: "@workflow/world-postgres";
  readonly workflowWorldVersion: string;
  readonly databaseFingerprint: string;
  readonly runtimeVariableNames: readonly string[];
  readonly imageId: string;
  readonly volumeName: string;
  readonly volumeBirth: string;
  readonly mount: typeof DOCKER_SESSIONS;
  readonly networkName: string;
  readonly inheritedNetworkId: string | null;
  readonly containerName: string;
  readonly host: "127.0.0.1";
  readonly requestedPort: number;
  readonly priorGenerationId: string | null;
  readonly priorContainerId: string | null;
  /** Set for the life of a target that uses Eve's DockerSandbox; absent for just-bash. */
  readonly sandbox?: "docker";
}

export interface DockerRecord {
  readonly root: string;
  readonly intent: DockerIntent;
  readonly volumeCreated: boolean;
  readonly networkId: string | undefined;
  readonly containerId: string | undefined;
  readonly port: number | undefined;
  readonly destroyed: boolean;
}

export interface DockerHistory {
  readonly records: readonly DockerRecord[];
  readonly current: DockerRecord | undefined;
  readonly pointer: string | undefined;
}

export function dockerResourceNames(identity: Pick<DockerIdentity, "environment" | "name" | "instance">, release: string) {
  const key = dockerTargetKey(identity.environment, identity.name);
  return {
    containerName: `eden-docker-service-${key}-${release}`,
    volumeName: `eden-docker-sessions-${key}-${identity.instance}`,
    networkName: `eden-docker-network-${key}-${identity.instance}`,
  };
}

export function dockerLabels(identity: DockerIdentity, role: "service" | "sessions" | "network" | "reservation") {
  return {
    "dev.eden.manager": "eden",
    "dev.eden.schema": "1",
    "dev.eden.provider": "docker",
    "dev.eden.project": identity.projectId,
    "dev.eden.environment": identity.environment,
    "dev.eden.name": identity.name,
    "dev.eden.instance": identity.instance,
    "dev.eden.role": role,
  };
}

export function fieldMatches(value: unknown, regex: RegExp): value is string {
  return typeof value === "string" && regex.test(value);
}

export function ownsPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

async function fileInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return unproven("The Docker state could not be read with containment proof.");
  }
}

async function optionalFile(path: string): Promise<Record<string, unknown> | undefined> {
  const info = await fileInfo(path);
  if (info === undefined) return undefined;
  if (!info.isFile() || info.size > 1024 * 1024 || await realpath(path).catch(() => "") !== path) {
    return unproven("A Docker evidence file is not a contained regular file.");
  }
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error();
    return data as Record<string, unknown>;
  } catch {
    return unproven("A Docker evidence file could not be decoded safely.");
  }
}

function readIntent(data: Record<string, unknown>, root: string, selector: DockerSelector, engineId: string): DockerIntent {
  const { instance, releaseId, inheritedNetworkId, requestedPort, priorGenerationId, priorContainerId } = data;
  const inherited = priorGenerationId !== null;
  if (
    data.schemaVersion !== 1 || data.target !== "docker" || data.status !== "intent" ||
    data.projectId !== dockerProjectId(selector.projectRoot) || data.environment !== selector.environment || data.name !== selector.name ||
    data.generationId !== basename(root) || !fieldMatches(data.generationId, GENERATION) ||
    !fieldMatches(instance, NONCE) || !fieldMatches(releaseId, NONCE) || !fieldMatches(data.reservationNonce, NONCE) ||
    !fieldMatches(data.sourceDigest, HASH) || !fieldMatches(data.outputDigest, HASH) ||
    !fieldMatches(data.eveVersion, /^[0-9][a-zA-Z0-9.+-]{0,90}$/u) ||
    data.workflowWorld !== "@workflow/world-postgres" || !fieldMatches(data.workflowWorldVersion, /^[0-9][a-zA-Z0-9.+-]{0,90}$/u) ||
    !fieldMatches(data.databaseFingerprint, HASH) ||
    !Array.isArray(data.runtimeVariableNames) || !data.runtimeVariableNames.every((name) => fieldMatches(name, /^[A-Za-z_][A-Za-z0-9_]*$/u)) ||
    !fieldMatches(data.imageId, DOCKER_IMAGE_ID) || !fieldMatches(data.volumeBirth, NONCE) ||
    data.mount !== DOCKER_SESSIONS || (data.sandbox !== undefined && data.sandbox !== "docker") || data.host !== "127.0.0.1" || !ownsPort(requestedPort) ||
    (inherited
      ? (!fieldMatches(priorGenerationId, GENERATION) || !fieldMatches(priorContainerId, DOCKER_OBJECT_ID) || !fieldMatches(inheritedNetworkId, DOCKER_OBJECT_ID))
      : (priorContainerId !== null || inheritedNetworkId !== null))
  ) return unproven("The Docker intent does not match this project's target and recorded resource shape.");
  const names = dockerResourceNames({ ...selector, instance }, releaseId);
  if (data.containerName !== names.containerName || data.networkName !== names.networkName || data.volumeName !== names.volumeName) {
    return unproven("The Docker intent records unexpected resource names.");
  }
  if (data.engineId !== engineId) {
    throw dockerFailure("EVE_DOCKER_ENGINE_MISMATCH", "This Docker target is recorded on a different engine.");
  }
  return data as unknown as DockerIntent;
}

export async function verifyDockerLayout(layout: EveTargetStateLayout): Promise<void> {
  if (!(await eveTargetFoldersLocal(layout))) {
    return unproven("The Docker state layout is not contained in this project.");
  }
  for (const path of [
    layout.artifactRoot, dirname(dirname(layout.deploymentRoot)), dirname(layout.deploymentRoot), layout.deploymentRoot,
    dirname(layout.targetRoot), layout.targetRoot, layout.generationsRoot, layout.lockRoot,
    join(layout.targetRoot, "preparations"), join(layout.targetRoot, "destroys"),
  ]) {
    const info = await fileInfo(path);
    if (info !== undefined && !info.isDirectory()) unproven("The Docker state layout crosses a symlink or a non-directory.");
  }
}

export async function readDockerHistory(
  layout: EveTargetStateLayout,
  selector: DockerSelector,
  engineId: string,
): Promise<DockerHistory> {
  await verifyDockerLayout(layout);
  const pointerPath = join(layout.targetRoot, "CURRENT");
  const hasPointer = await fileInfo(pointerPath) !== undefined;
  const pointer = hasPointer ? await readEveTargetPointer(layout.targetRoot) : undefined;
  const currentRoot = hasPointer ? await readEveTargetGeneration(layout.targetRoot) : undefined;
  if (hasPointer && (pointer === undefined || currentRoot === undefined || dirname(currentRoot) !== layout.generationsRoot)) {
    unproven("Docker CURRENT does not name a contained generation.");
  }
  const entries = await readdir(layout.generationsRoot).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? [] : unproven("The Docker generation inventory is unreadable."),
  );
  const records: DockerRecord[] = [];
  for (const name of entries.sort()) {
    if (!GENERATION.test(name) && !TRANSIENT_GENERATION.test(name)) {
      unproven("The Docker state contains an unexpected generation entry.");
    }
    const root = join(layout.generationsRoot, name);
    if (!(await fileInfo(root))?.isDirectory() || await realpath(root).catch(() => "") !== root) {
      unproven("A Docker generation is not a contained directory.");
    }
    const raw = await optionalFile(join(root, "intent.json"));
    if (raw === undefined) {
      if (root === currentRoot) unproven("Docker CURRENT names a generation without an intent.");
      continue;
    }
    const intent = readIntent(raw, root, selector, engineId);
    const aborted = await optionalFile(join(root, "aborted.json"));
    if (aborted !== undefined) {
      const refused = aborted.status === "reservation-refused";
      if ((!refused && (aborted.status !== "not-promoted" || aborted.instance !== intent.instance)) ||
        root === currentRoot || (await Promise.all((refused
          ? ["reservation", "container", "volume", "network", "binding", "deployed", "destroyed"]
          : ["destroyed"]).map((kind) => fileInfo(join(root, `${kind}.json`)))))
          .some((item) => item !== undefined)) {
        unproven("An aborted Docker intent has conflicting evidence.");
      }
      continue;
    }
    const volume = await optionalFile(join(root, "volume.json"));
    const network = await optionalFile(join(root, "network.json"));
    const service = await optionalFile(join(root, "container.json"));
    const binding = await optionalFile(join(root, "binding.json"));
    const deployed = await optionalFile(join(root, "deployed.json"));
    const destroyed = await optionalFile(join(root, "destroyed.json"));
    if (
      (volume !== undefined && (volume.name !== intent.volumeName || volume.birth !== intent.volumeBirth)) ||
      (network !== undefined && (network.name !== intent.networkName || !fieldMatches(network.id, DOCKER_OBJECT_ID))) ||
      (service !== undefined && (service.name !== intent.containerName || !fieldMatches(service.id, DOCKER_OBJECT_ID))) ||
      (binding !== undefined && (service === undefined || binding.containerId !== service.id ||
        binding.port !== intent.requestedPort)) ||
      (deployed !== undefined && (deployed.status !== "deployed" || service === undefined || deployed.containerId !== service.id ||
        !ownsPort(deployed.port) || deployed.port !== binding?.port ||
        deployed.origin !== `http://127.0.0.1:${deployed.port}`)) ||
      (destroyed !== undefined && (destroyed.status !== "destroyed" || destroyed.instance !== intent.instance))
    ) unproven("A Docker receipt disagrees with its generation intent.");
    const networkId = typeof network?.id === "string" ? network.id : intent.inheritedNetworkId ?? undefined;
    const volumeCreated = volume !== undefined || intent.priorGenerationId !== null;
    if ((deployed !== undefined && (networkId === undefined || !volumeCreated)) ||
      (network !== undefined && intent.inheritedNetworkId !== null && network.id !== intent.inheritedNetworkId)) {
      unproven("A Docker deployment receipt does not prove its persisted network and volume.");
    }
    records.push({
      root, intent, volumeCreated, networkId,
      containerId: typeof service?.id === "string" ? service.id : undefined,
      port: typeof deployed?.port === "number" ? deployed.port : undefined,
      destroyed: destroyed !== undefined,
    });
  }
  const current = records.find((record) => record.root === currentRoot);
  if (hasPointer && (current === undefined || current.port === undefined)) {
    unproven("Docker CURRENT does not name a proved promoted generation.");
  }
  for (const { intent } of records) {
    if (intent.priorGenerationId === null) continue;
    const prior = records.find((r) => r.intent.generationId === intent.priorGenerationId);
    if (prior === undefined || prior.containerId !== intent.priorContainerId || prior.intent.instance !== intent.instance ||
      prior.intent.volumeBirth !== intent.volumeBirth || prior.networkId !== intent.inheritedNetworkId || prior.port !== intent.requestedPort) {
      unproven("A Docker update intent does not identify an exact contained predecessor.");
    }
  }
  if (new Set(records.filter((r) => !r.destroyed).map((r) => r.intent.instance)).size > 1) {
    unproven("More than one Docker target instance has unfinished evidence.");
  }
  return { records, current, pointer };
}

export interface DockerProbeReference {
  readonly kind: "container" | "network";
  readonly role: string;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly id?: string;
}

async function dockerProbeReferences(root: string, nonce: string, engineId: string): Promise<DockerProbeReference[]> {
  const references: DockerProbeReference[] = [];
  for (const { kind, role } of PROBE_ROLES) {
    const name = dockerProbeResourceName(nonce, role);
    const planned = await optionalFile(join(root, `probe-${role}-intent.json`));
    const created = await optionalFile(join(root, `probe-${role}-created.json`));
    const removed = await optionalFile(join(root, `probe-${role}-removed.json`));
    if (planned === undefined && created === undefined && removed === undefined) continue;
    const labels = planned?.labels;
    if (planned?.name !== name || planned.nonce !== nonce || planned.kind !== kind || planned.role !== role ||
      planned.status !== "intent" || planned.engineId !== engineId ||
      typeof labels !== "object" || labels === null || Array.isArray(labels) ||
      (created !== undefined && (created.name !== planned.name || created.engineId !== engineId ||
        created.nonce !== planned.nonce || created.kind !== kind || created.role !== role ||
        created.status !== "created" || !fieldMatches(created.id, DOCKER_OBJECT_ID))) ||
      (removed !== undefined && (created === undefined || removed.id !== created.id || removed.name !== planned.name ||
        removed.engineId !== engineId || removed.nonce !== planned.nonce || removed.kind !== kind ||
        removed.role !== role || removed.status !== "removed"))) {
      unproven("A journaled Docker probe has disputed receipts.");
    }
    if (removed !== undefined) continue;
    references.push({
      kind, role, name, labels: labels as Readonly<Record<string, string>>,
      ...(typeof created?.id === "string" ? { id: created.id } : {}),
    });
  }
  return references;
}

export async function dockerApplyProbeReferences(record: DockerRecord): Promise<readonly DockerProbeReference[]> {
  return dockerProbeReferences(record.root, record.intent.reservationNonce, record.intent.engineId);
}

export async function dockerPreparationProbeReferences(
  layout: EveTargetStateLayout, selector: DockerSelector, engineId: string,
): Promise<readonly DockerProbeReference[]> {
  const references: DockerProbeReference[] = [];
  const directory = join(layout.targetRoot, "preparations");
  for (const nonce of (await readdir(directory).catch(() => [])).sort()) {
    const root = join(directory, nonce);
    if (!NONCE.test(nonce) || !(await fileInfo(root))?.isDirectory() || await realpath(root).catch(() => "") !== root) {
      unproven("The Docker preparation inventory is uncontained or unexpected.");
    }
    const intent = await optionalFile(join(root, "intent.json"));
    if (intent === undefined) continue;
    if (intent.schemaVersion !== 1 || intent.target !== "docker" || intent.status !== "intent" ||
      intent.operation !== "prepare" || intent.engineId !== engineId ||
      intent.projectId !== dockerProjectId(selector.projectRoot) || intent.nonce !== nonce) {
      unproven("A Docker preparation intent does not match this target.");
    }
    if (!fieldMatches(intent.generationId, GENERATION)) continue;
    references.push(...await dockerProbeReferences(root, nonce, engineId));
  }
  return references;
}

export async function writeDockerMutationIntent(
  layout: EveTargetStateLayout,
  category: "preparations" | "destroys",
  reservation: string,
  details: unknown,
): Promise<EveGenerationStateWriter> {
  if (!NONCE.test(reservation)) throw new Error("Invalid Docker mutation nonce.");
  await verifyDockerLayout(layout);
  const root = join(layout.targetRoot, category, reservation);
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  const writer = dockerGenerationWriter(layout, root);
  await dockerEvidence(writer, "intent", details);
  return writer;
}

async function sync(path: string): Promise<void> {
  const handle = await open(path, "r");
  await handle.sync().finally(() => handle.close());
}

export function dockerGenerationWriter(layout: EveTargetStateLayout, root: string): EveGenerationStateWriter {
  const base = eveGenerationStateWriter(layout, root);
  const verify = async () => {
    await verifyDockerLayout(layout);
    if (!(await fileInfo(root))?.isDirectory() || await realpath(root).catch(() => "") !== root) {
      unproven("The Docker evidence directory is no longer contained.");
    }
  };
  return {
    async writeEvidence(filename, data) {
      await verify();
      // Renamed into place so a run killed mid-write never leaves half a record.
      const staged = `${filename}.${nonce()}.tmp`;
      await base.writeEvidence(staged, data);
      await sync(join(root, staged));
      await rename(join(root, staged), join(root, filename));
      await sync(root);
    },
    async promote() {
      await verify();
      if (dirname(root) !== layout.generationsRoot) unproven("Only a contained Docker deployment generation can be promoted.");
      return base.promote();
    },
  };
}

export function dockerEvidence(writer: EveGenerationStateWriter, kind: string, data: unknown): Promise<void> {
  return writer.writeEvidence(`${kind}.json`, `${JSON.stringify(data, null, 2)}\n`);
}

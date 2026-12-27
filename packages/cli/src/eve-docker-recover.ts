import { randomUUID } from "node:crypto";
import { lstat, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import { dockerFailure, selectDockerEngine, type DockerEngine } from "./eve-docker-engine.js";
import { inspectNetwork, inspectService, inspectVolume } from "./eve-docker-resources.js";
import {
  dockerApplyProbeReferences,
  dockerEvidence,
  dockerGenerationWriter,
  dockerLayout,
  dockerPreparationProbeReferences,
  dockerProjectId,
  dockerReservationName,
  dockerTargetKey,
  readDockerHistory,
  type DockerProbeReference,
  type DockerRecord,
  type DockerSelector,
} from "./eve-docker-state.js";
import type { EvePreflightWarning } from "./eve-control-plane.js";
import type { EveTargetStateLayout } from "./eve-target-state.js";

/** Where a process id means something: this machine and, on Linux, this pid namespace. */
export async function processNamespace(): Promise<string | undefined> {
  if (process.platform !== "linux") return hostname();
  const [machine, pids] = await Promise.all([
    readFile("/etc/machine-id", "utf8").catch(() => ""),
    readlink("/proc/self/ns/pid").catch(() => undefined),
  ]);
  return pids === undefined ? undefined : `${hostname()} ${machine.trim()} ${pids}`;
}

/** Removes a project lock whose process is gone from this namespace. Every other lock stays, 0.19.1's too. */
export async function reclaimDockerLock(path: string): Promise<boolean> {
  const content = await readFile(path, "utf8").catch(() => undefined);
  if (content === undefined) return false;
  try {
    const { pid, namespace } = JSON.parse(content) as { pid?: unknown; namespace?: unknown };
    if (namespace === undefined || namespace !== await processNamespace() ||
      typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return false;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
  }
  const aside = `${path}.${randomUUID()}`;
  if (!(await rename(path, aside).then(() => true, () => false))) return false;
  const moved = await readFile(aside, "utf8");
  if (moved !== content) await writeFile(path, moved, { flag: "wx", mode: 0o600 });
  await rm(aside);
  return moved === content;
}

async function wroteNonce(layout: EveTargetStateLayout, nonce: string): Promise<boolean> {
  if (await lstat(join(layout.targetRoot, "destroys", nonce, "intent.json")).then(() => true, () => false)) return true;
  for (const generation of await readdir(layout.generationsRoot).catch(() => [])) {
    const intent = await readFile(join(layout.generationsRoot, generation, "intent.json"), "utf8").catch(() => "");
    if (intent.includes(`"reservationNonce": "${nonce}"`)) return true;
  }
  return false;
}

/** A migration keeps running in its container after the CLI dies. Nothing else starts until it has ended. */
async function removeProbes(engine: DockerEngine, references: readonly DockerProbeReference[]) {
  const retained: { kind: "container" | "network"; name: string; reason: string }[] = [];
  for (const { kind, role, name, labels, id } of references) {
    const fields = kind === "container" ? ["Id", "Name", "Config.Labels", "State.Running"] : ["Id", "Name", "Labels", "Containers"];
    const found = id === undefined ? undefined : await engine.inspect<[string, string, Record<string, string> | null, boolean?]>(kind, id, fields);
    if (found === undefined) {
      if (await engine.inspect(kind, name, ["Id"]) !== undefined) {
        retained.push({ kind, name, reason: id === undefined ? "no creation receipt records its exact ID" : `recorded ID ${id} is absent and another resource uses the name` });
      }
      continue;
    }
    const [observedId, observedName, actualLabels, running] = found;
    const actual = actualLabels ?? {};
    if (observedId !== id || observedName !== (kind === "container" ? `/${name}` : name) ||
      Object.entries(labels).some(([key, value]) => actual[key] !== value)) {
      retained.push({ kind, name, reason: `Docker does not match its recorded receipt and ID ${id}` });
      continue;
    }
    if (kind === "network" && Object.keys((found[3] as unknown as Record<string, unknown> | null) ?? {}).length > 0) {
      retained.push({ kind, name, reason: "it still has attached containers" });
      continue;
    }
    if (running === true) {
      if (role === "connectivity" || role === "migration" || role === "boot-bootstrap") {
        if (await engine.script(["wait", id]) !== undefined) {
          throw dockerFailure("EVE_DEPLOY_BUSY", `A database step of an interrupted deploy is still running in container ${name}.`,
            `Wait until docker inspect ${name} shows it exited, then rerun the same eden command.`);
        }
      } else {
        await engine.mutate(["container", "stop", "--time", "5", id]);
      }
    }
    await engine.mutate([kind, "rm", id]);
  }
  return retained;
}

/** Writes the receipts an interrupted run did not get to, for resources that carry its intent's exact names and labels. */
async function completeReceipts(engine: DockerEngine, layout: EveTargetStateLayout, record: DockerRecord): Promise<void> {
  const { intent } = record;
  const writer = dockerGenerationWriter(layout, record.root);
  let { networkId } = record;
  if (networkId === undefined) {
    const found = await engine.inspect<[string]>("network", intent.networkName, ["Id"]);
    if (found !== undefined && await inspectNetwork(engine, { ...record, networkId: found[0] }, new Set(await peers(engine, found[0])))) {
      networkId = found[0];
      await dockerEvidence(writer, "network", { id: networkId, name: intent.networkName });
    }
  }
  if (!record.volumeCreated && await inspectVolume(engine, { ...record, volumeCreated: true })) {
    await dockerEvidence(writer, "volume", { name: intent.volumeName, birth: intent.volumeBirth });
  }
  if (record.containerId === undefined) {
    const found = await engine.inspect<[string]>("container", intent.containerName, ["Id"]);
    if (found !== undefined && await inspectService(engine, { ...record, networkId, containerId: found[0] })) {
      await dockerEvidence(writer, "container", { id: found[0], name: intent.containerName });
    }
  }
}

async function peers(engine: DockerEngine, networkId: string): Promise<string[]> {
  const found = await engine.inspect<[Record<string, unknown> | null]>("network", networkId, ["Containers"]);
  return Object.keys(found?.[0] ?? {});
}

/**
 * Takes over what a dead run of this project folder left behind. The caller holds the project lock, so a
 * reservation this folder wrote has no live owner.
 */
export async function settleInterruptedDocker(
  selector: DockerSelector, refuse?: (records: readonly DockerRecord[]) => void,
): Promise<readonly EvePreflightWarning[]> {
  const layout = dockerLayout(selector);
  const written = await Promise.all([layout.generationsRoot, join(layout.targetRoot, "destroys"), join(layout.targetRoot, "preparations")]
    .map((path) => readdir(path).catch(() => [])));
  if (written.every((entries) => entries.length === 0)) return [];
  // An unreachable engine is reported by the command's own check.
  const engine = await selectDockerEngine(selector.projectRoot).catch(() => undefined);
  if (engine === undefined) return [];
  const { records, current } = await readDockerHistory(layout, selector, engine.id);
  refuse?.(records);
  const references: DockerProbeReference[] = [];
  for (const record of records) {
    if (!record.destroyed) references.push(...await dockerApplyProbeReferences(record));
  }
  references.push(...await dockerPreparationProbeReferences(layout, selector, engine.id));
  const retained = await removeProbes(engine, references);
  const reservation = await engine.inspect<[string, Record<string, string> | null, boolean]>(
    "container", dockerReservationName(dockerTargetKey(selector.environment, selector.name)),
    ["Id", "Config.Labels", "State.Running"],
  );
  if (reservation !== undefined) {
    const [id, labels, running] = reservation;
    const nonce = labels?.["dev.eden.reservation"] ?? "";
    if (!running && labels?.["dev.eden.project"] === dockerProjectId(selector.projectRoot) &&
      /^[a-f0-9]{32}$/u.test(nonce) && await wroteNonce(layout, nonce)) {
      await engine.mutate(["rm", id]);
    }
  }
  for (const record of records) {
    if (!record.destroyed && record !== current && record.port === undefined) await completeReceipts(engine, layout, record);
  }
  if (retained.length === 0) return [];
  return [{
    id: "EVE_DOCKER_PROBES_RETAINED", message: `Left ${retained.length} Docker probe ${retained.length === 1 ? "resource" : "resources"} in place: ${retained.map(({ kind, name, reason }) => `${kind} ${name} (${reason})`).join("; ")}.`,
    remediation: "Inspect the exact recorded Docker resource and its receipts under .eden/eve-deploy/providers/docker/targets/ before removing it manually. Never remove a resource by name alone.",
  }];
}

/** Whether a deployed target has no Eden service running, so the person knows not to wait. */
export async function dockerAgentOffline(selector: DockerSelector): Promise<boolean> {
  const engine = await selectDockerEngine(selector.projectRoot);
  const { records, current } = await readDockerHistory(dockerLayout(selector), selector, engine.id);
  if (current === undefined || current.destroyed) return false;
  for (const { intent } of records) {
    const found = await engine.inspect<[boolean]>("container", intent.containerName, ["State.Running"]);
    if (found?.[0] === true) return false;
  }
  return true;
}

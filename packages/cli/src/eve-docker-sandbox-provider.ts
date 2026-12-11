import { randomBytes, createHash } from "node:crypto";
import { isIP } from "node:net";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { runtimeConfigExclusion } from "./eve-candidate.js";
import { check } from "./eve-checks.js";
import type { EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import { directPostgresUrl, dockerDatabaseFingerprint, dockerFailure, unproven, type DockerEngine } from "./eve-docker-engine.js";
import { bootstrapEveDockerPostgres, verifyEveDockerPostgres } from "./eve-docker-postgres.js";
import { dockerRunFailure, type DockerCandidateResult, type DockerDestroyResult } from "./eve-docker-provider.js";
import { proveDockerDatabaseAvailable, proveDockerHealth, retireDockerImage, type DockerRetainedImage } from "./eve-docker-resources.js";
import { sandboxDestroyCommand, stoppedPredecessorFailure } from "./eve-docker-sandbox-command.js";
import {
  createSandboxJournal, MAX_SANDBOX_EVIDENCE_BYTES, readSandboxEvidence, sandboxEvidence, sandboxGenerationWriter, sandboxJournalEntries, syncSandboxDirectory,
} from "./eve-docker-sandbox-journal.js";
import {
  SANDBOX_ID_FIELD, buildSandboxImage, inspectSandboxImage, retireSandboxImage, sandboxBrokerSpec,
  sandboxImageSpecs, sandboxNetworkSpec, sandboxOfflineHelperSpec,
  sandboxProxySpec, sandboxResourceOperations, sandboxServiceSpec, sandboxVolumeSpec,
  sandboxReservationSpec, sandboxGatewayHelperSpec, sandboxSpecDigest, inspectSandboxSession, stopSandboxWorker, removeSandboxWorker, removeSandboxWorkspace,
  validateSandboxResourceReceipt, validateSandboxResourceSpec, validateSandboxImageReceipt, validateSandboxImageSpec,
  type SandboxContainerInput, type SandboxContainerSpec, type SandboxImageReceipt, type SandboxResourceReceipt, type SandboxResourceSpec,
} from "./eve-docker-sandbox-resources.js";
import {
  SandboxAdminUnavailable, sandboxAdmin, sandboxExec, sandboxInventoryParser, sandboxOfflineDisk, sandboxOfflineInventory, sandboxOfflineEmpty, sandboxProxyReady, validateSandboxSessionRow,
  type SandboxAdminStatus, type SandboxLedgerHeader, type SandboxSessionRow,
} from "./eve-docker-sandbox-exec.js";
import { runDockerSandboxCanary, type DockerSandboxCanaryWitness } from "./eve-docker-sandbox-canary.js";
import {
  readSandboxHistory, SANDBOX_ROLES, sandboxDigest, sandboxObject, sandboxResourceName,
  type SandboxFixedRole, type SandboxHistory, type SandboxIntent, type SandboxRecord, type SandboxResourcePlan,
} from "./eve-docker-sandbox-state.js";
import { dockerApplyProbeReferences, dockerLayout, dockerProjectId, dockerResourceNames, dockerTargetKey, nonce, type DockerIdentity } from "./eve-docker-state.js";
import { revalidateEveProjectCandidateInputs, type EveProjectBuildCandidate } from "./eve-packaging.js";
import type { EveRuntimeConfig } from "./eve-runtime-config.js";
import { revalidateEveRuntimeCandidate } from "./eve-runtime-image.js";
import { eveTargetStateWriter, readEveTargetPointerStrict, type EveGenerationStateWriter } from "./eve-target-state.js";
import { EveCliError, type EveCliExecutionRequest } from "./eve.js";

function interrupted(request: Pick<EveCliExecutionRequest, "environment" | "name">): never {
  throw dockerFailure("DEPLOY_INDETERMINATE", "An interrupted sandbox transaction is retained; no predecessor will be restarted.",
    `Resolve the exact lock, reservation and ownership evidence on the recorded engine, then run ${sandboxDestroyCommand(request)} from this checkout with --project set to the selected project.`);
}

const identityOf = (intent: DockerIdentity): DockerIdentity => ({ projectId: intent.projectId, environment: intent.environment, name: intent.name, instance: intent.instance });
const sameHistory = (a: SandboxHistory, b: SandboxHistory) => a.pointer === b.pointer && isDeepStrictEqual(a.records, b.records);

interface JournalContext {
  readonly request: EveCliExecutionRequest;
  readonly engine: DockerEngine;
  readonly root: string;
  readonly writer: EveGenerationStateWriter;
}

async function step<T>(ctx: JournalContext, name: string, subject: unknown, action: () => Promise<unknown>, prove: () => Promise<T | undefined>): Promise<T> {
  const layout = dockerLayout(ctx.request);
  const plan = { version: 1, status: "intent", engineId: ctx.engine.id, subject };
  const existing = await readSandboxEvidence(layout, ctx.root, `${name}-intent.json`);
  const verified = await readSandboxEvidence(layout, ctx.root, `${name}-verified.json`);
  if (existing !== undefined && !isDeepStrictEqual(existing, plan)) unproven("A sandbox operation intent changed during recovery.");
  if (verified !== undefined && (existing === undefined || verified.status !== "verified" || verified.intentDigest !== sandboxDigest(plan))) {
    unproven("A sandbox operation receipt has no matching immutable intent.");
  }
  if (existing === undefined) {
    await sandboxEvidence(ctx.writer, `${name}-intent`, plan);
    try { await action(); } catch (error: unknown) {
      if (await prove() === undefined) throw error;
    }
  }
  const value = await prove();
  if (value === undefined) interrupted(ctx.request);
  if (verified === undefined) await sandboxEvidence(ctx.writer, `${name}-verified`, {
    version: 1, status: "verified", engineId: ctx.engine.id, intentDigest: sandboxDigest(plan), value,
  });
  return value;
}

async function createResource(ctx: JournalContext, key: string, spec: SandboxResourceSpec, generationId: string, values?: Readonly<Record<string, string>>): Promise<SandboxResourceReceipt> {
  await sandboxEvidence(ctx.writer, `${key}-intent`, { status: "intent", generationId, spec });
  const receipt = await sandboxResourceOperations(ctx.engine).create(spec, values);
  await sandboxEvidence(ctx.writer, key === "service" ? "container" : `${key}-created`, {
    status: "created", generationId, receipt, ...(key === "service" ? { id: receipt.id, name: receipt.spec.name } : {}),
  });
  return receipt;
}

async function removeResource(ctx: JournalContext, key: string, receipt: SandboxResourceReceipt): Promise<void> {
  const ops = sandboxResourceOperations(ctx.engine);
  if (receipt.spec.kind === "container") await stopResource(ctx, key, receipt);
  await step(ctx, `${key}-remove`, receipt, () => ops.remove(receipt), async () =>
    await ops.inspect(receipt) === undefined ? { absent: true, specDigest: receipt.specDigest, id: receipt.id } : undefined);
}

async function stopResource(ctx: JournalContext, key: string, receipt: SandboxResourceReceipt): Promise<void> {
  const ops = sandboxResourceOperations(ctx.engine);
  await step(ctx, `${key}-restart-off`, receipt, () => ops.setRestart(receipt, "no"), async () => {
    const found = await ops.inspect(receipt);
    return found === undefined ? { absent: true } : found.state?.restart === "no" ? found : undefined;
  });
  await step(ctx, `${key}-stop`, receipt, () => ops.stop(receipt), async () => {
    const found = await ops.inspect(receipt);
    return found === undefined ? { absent: true } : found.state?.running === false && found.state.restart === "no" ? found : undefined;
  });
}

async function startResource(ctx: JournalContext, key: string, receipt: SandboxResourceReceipt): Promise<SandboxResourceReceipt> {
  const ops = sandboxResourceOperations(ctx.engine);
  return step(ctx, `${key}-start`, receipt, () => ops.start(receipt), async () => {
    const found = await ops.inspect(receipt);
    return found?.state?.running === true && found.state.restart === "no" ? found : undefined;
  });
}

async function requireCapabilities(engine: DockerEngine): Promise<void> {
  const text = await engine.read(["info", "--format", "[{{json .MemoryLimit}},{{json .SwapLimit}},{{json .PidsLimit}},{{json .CPUCfsQuota}},{{json .SecurityOptions}}]"]);
  let values: unknown;
  try { values = JSON.parse(text); } catch { values = undefined; }
  if (!Array.isArray(values) || values.length !== 5 || values.slice(0, 4).some((value) => value !== true) ||
    !Array.isArray(values[4]) || !values[4].some((value: unknown) => typeof value === "string" && /^name=seccomp,profile=(?:builtin|default)$/u.test(value))) {
    throw dockerFailure("EVE_DOCKER_SANDBOX_POLICY", "The engine does not prove the required cgroup limits and default seccomp profile.");
  }
  await engine.assertPinned();
}

async function buildImages(ctx: JournalContext, identity: DockerIdentity, release: string, includeProxy: boolean, brokerOnly = false): Promise<readonly SandboxImageReceipt[]> {
  const specs = await sandboxImageSpecs(ctx.engine, identity, release, includeProxy);
  const images: SandboxImageReceipt[] = [];
  for (const spec of specs.filter((value) => !brokerOnly || value.role === "broker-image")) {
    await sandboxEvidence(ctx.writer, `${spec.role}-intent`, { status: "intent", spec });
    const receipt = await buildSandboxImage(ctx.engine, spec);
    await sandboxEvidence(ctx.writer, `${spec.role}-verified`, { status: "verified", receipt });
    images.push(receipt);
  }
  return images;
}

function imageFor(images: readonly SandboxImageReceipt[], role: SandboxImageReceipt["spec"]["role"]): SandboxImageReceipt {
  const image = images.find((value) => value.spec.role === role);
  if (image === undefined) return unproven("An exact helper image receipt is missing.");
  return image;
}

function containerInput(engine: DockerEngine, identity: DockerIdentity, release: string, image: SandboxImageReceipt): SandboxContainerInput {
  return { engineId: engine.id, identity, release, imageId: image.id, platform: image.spec.platform, imageEnvNames: image.envNames };
}

export async function checkSandboxCapacity(input: {
  request: EveCliExecutionRequest; engine: DockerEngine; history: SandboxHistory; writer: EveGenerationStateWriter; nonce: string;
}): Promise<void> {
  const { request, engine, history, writer } = input;
  await requireCapabilities(engine);
  const ops = sandboxResourceOperations(engine);
  const broker = history.current?.resources.broker;
  if (broker !== undefined && (await ops.inspect(broker))?.state?.running) {
    await sandboxAdmin(engine, broker, "disk");
    return;
  }
  const root = join(dockerLayout(request).targetRoot, "preparations", input.nonce);
  const ctx = { request, engine, writer, root };
  const identity: DockerIdentity = history.current?.intent ?? {
    projectId: dockerProjectId(request.projectRoot), environment: request.environment, name: request.name, instance: nonce(),
  };
  const release = nonce();
  const images = await buildImages(ctx, identityOf(identity), release, false, true);
  const image = imageFor(images, "broker-image");
  let volume: SandboxResourceReceipt | undefined;
  let helper: SandboxResourceReceipt | undefined;
  let imageRetained = false;
  try {
    volume = await createResource(ctx, "disk-volume", sandboxVolumeSpec({ engineId: engine.id, identity: identityOf(identity),
      role: "helper", birth: nonce(), probeNonce: input.nonce }), "capacity");
    helper = await createResource(ctx, "disk-helper", sandboxOfflineHelperSpec({ ...containerInput(engine, identityOf(identity), release, image),
      probeNonce: input.nonce, operation: "disk", volume }), "capacity");
    await sandboxEvidence(writer, "disk-check-intent", { status: "intent", helper });
    const proof = await sandboxOfflineDisk(engine, helper);
    await sandboxEvidence(writer, "disk-check-verified", { status: "verified", proof });
  } finally {
    if (helper !== undefined) await removeResource(ctx, "disk-helper", helper);
    if (volume !== undefined) await removeResource(ctx, "disk-volume", volume);
    for (const receipt of images) {
      const retained = await retireSandboxImage(engine, receipt);
      imageRetained ||= retained !== undefined;
    }
  }
  if (imageRetained) throw dockerFailure("CLEANUP_UNVERIFIED", "The exact disposable capacity-check image was retained.");
}

export async function checkSandboxPreparations(input: {
  request: EveCliExecutionRequest; engine: DockerEngine; recover: boolean;
}): Promise<{ identity?: DockerIdentity; removed: boolean; retainedImages: DockerRetainedImage[] }> {
  const { request, engine, recover } = input;
  const layout = dockerLayout(request);
  const ops = sandboxResourceOperations(engine);
  const result: { identity?: DockerIdentity; removed: boolean; retainedImages: DockerRetainedImage[] } = { removed: false, retainedImages: [] };
  for (const root of await sandboxJournalEntries(layout, "preparations")) {
    const intent = await readSandboxEvidence(layout, root, "intent.json");
    if (intent?.schemaVersion !== 2 || intent.target !== "docker" || intent.operation !== "prepare" || intent.status !== "intent" ||
      intent.engineId !== engine.id || intent.projectId !== dockerProjectId(request.projectRoot) || intent.nonce !== root.split("/").at(-1) ||
      typeof intent.generationId !== "string" || !/^(?:docker-[a-f0-9]{32}|preflight-[a-f0-9-]{36})$/u.test(intent.generationId)) {
      unproven("A sandbox preparation has disputed engine or project evidence.");
    }
    const ctx = { request, engine, root, writer: sandboxGenerationWriter(layout, root) };
    const probes = await dockerApplyProbeReferences({ root, intent: { engineId: engine.id, reservationNonce: String(intent.nonce) } },
      ["disposable-network", "postgres-sidecar", "boot-bootstrap", "runtime-boot", "port-allocation-network", "port-allocation",
        "connectivity-network", "connectivity", "migration-network", "migration"]);
    for (const probe of probes) {
      if (await engine.inspect(probe.kind, probe.name, [SANDBOX_ID_FIELD[probe.kind]]) !== undefined ||
        (probe.id !== undefined && await engine.inspect(probe.kind, probe.id, [SANDBOX_ID_FIELD[probe.kind]]) !== undefined)) interrupted(request);
    }
    const packagingIntent = await readSandboxEvidence(layout, root, "packaging-container-intent.json");
    const packagingCreated = await readSandboxEvidence(layout, root, "packaging-container-created.json");
    if (packagingCreated !== undefined && packagingIntent === undefined) unproven("A preparation packaging receipt has no creation intent.");
    if (packagingIntent !== undefined) {
      if (packagingIntent.engineId !== engine.id || packagingIntent.status !== "intent" || packagingIntent.kind !== "container" ||
        typeof packagingIntent.name !== "string" || !/^eden-eve-packaging-[a-f0-9-]{36}$/u.test(packagingIntent.name) ||
        (packagingCreated !== undefined && (packagingCreated.name !== packagingIntent.name || packagingCreated.engineId !== engine.id ||
          packagingCreated.status !== "created" || typeof packagingCreated.id !== "string" || !/^[a-f0-9]{64}$/u.test(packagingCreated.id)))) {
        unproven("A preparation packaging container has disputed receipt references.");
      }
      if (await engine.inspect("container", packagingIntent.name, ["ID"]) !== undefined ||
        (packagingCreated !== undefined && await engine.inspect("container", String(packagingCreated.id), ["ID"]) !== undefined)) interrupted(request);
    }
    const imageIntent = await readSandboxEvidence(layout, root, "broker-image-intent.json");
    const imageProof = await readSandboxEvidence(layout, root, "broker-image-verified.json");
    const image = imageProof === undefined ? undefined : validateSandboxImageReceipt(imageProof.receipt);
    if (imageIntent !== undefined) {
      const spec = validateSandboxImageSpec(imageIntent.spec);
      if (imageIntent.status !== "intent" || spec.engineId !== engine.id || spec.role !== "broker-image" ||
        spec.identity.projectId !== intent.projectId || spec.identity.environment !== request.environment || spec.identity.name !== request.name ||
        (image !== undefined && (imageProof?.status !== "verified" || !isDeepStrictEqual(image.spec, spec)))) {
        unproven("The preparation image has no exact supported build intent.");
      }
      if (image === undefined && await engine.inspect("image", spec.name, ["ID"]) !== undefined) interrupted(request);
    } else if (image !== undefined) unproven("The preparation image receipt has no build intent.");
    if (image !== undefined) result.identity = image.spec.identity;
    const receipts: SandboxResourceReceipt[] = [];
    for (const key of ["disk-volume", "disk-helper"]) {
      const planned = await readSandboxEvidence(layout, root, `${key}-intent.json`);
      const created = await readSandboxEvidence(layout, root, `${key}-created.json`);
      const name = `eden-eve-probe-${String(intent.nonce)}-sandbox-${key === "disk-helper" ? "disk" : key}`;
      const kind = key === "disk-helper" ? "container" as const : "volume" as const;
      if (planned === undefined) {
        if (created !== undefined) unproven("A preparation object receipt has no creation intent.");
        if (await engine.inspect(kind, name, [SANDBOX_ID_FIELD[kind]]) !== undefined) interrupted(request);
        continue;
      }
      const spec = validateSandboxResourceSpec(planned.spec);
      if (image === undefined || planned.status !== "intent" || planned.generationId !== "capacity" || spec.kind !== kind || spec.role !== "helper" ||
        spec.name !== name || spec.engineId !== engine.id || !isDeepStrictEqual(spec.identity, image.spec.identity) || spec.probeNonce !== intent.nonce ||
        (spec.kind === "container" && (receipts.length !== 1 || !isDeepStrictEqual(spec, sandboxOfflineHelperSpec({
          ...containerInput(engine, image.spec.identity, image.spec.release, image), probeNonce: String(intent.nonce),
          operation: "disk", volume: receipts[0]!,
        }))))) {
        unproven("A preparation object has disputed image or scratch-volume lineage.");
      }
      if (created === undefined) {
        if (await engine.inspect(kind, name, [SANDBOX_ID_FIELD[kind]]) !== undefined) interrupted(request);
        continue;
      }
      const receipt = validateSandboxResourceReceipt(created.receipt);
      if (created.status !== "created" || created.generationId !== "capacity" || !isDeepStrictEqual(receipt.spec, spec)) {
        unproven("A preparation object has no exact creation receipt.");
      }
      receipts.push(receipt);
    }
    for (const receipt of [...receipts].reverse()) {
      const present = await ops.inspect(receipt) !== undefined;
      if (!recover && present) interrupted(request);
      if (recover) {
        if (receipt.spec.kind !== "container" && (await ops.consumers(receipt)).length !== 0) unproven("A preparation scratch volume has a stopped or running consumer.");
        await removeResource(ctx, receipt.spec.kind === "container" ? "disk-helper" : "disk-volume", receipt);
        result.removed ||= present;
      }
    }
    if (image !== undefined) {
      if (!recover && await inspectSandboxImage(engine, image)) interrupted(request);
      if (recover) {
        const retained = await retireSandboxImage(engine, image);
        if (retained !== undefined) result.retainedImages.push(retained);
      }
    }
  }
  return result;
}

function lineage(history: SandboxHistory): Set<string> {
  const chain = new Set<string>();
  let record = history.current;
  while (record !== undefined) {
    if (chain.has(record.intent.generationId)) unproven("The sandbox predecessor lineage is cyclic.");
    chain.add(record.intent.generationId);
    record = history.records.find((r) => r.intent.generationId === record?.intent.priorGenerationId);
  }
  return chain;
}

export async function inspectSandboxTarget(engine: DockerEngine, history: SandboxHistory): Promise<void> {
  const chain = lineage(history);
  const pending = history.records.find((record) => !record.destroyed && !record.aborted && !chain.has(record.intent.generationId));
  if (pending !== undefined) interrupted(pending.intent);
  const ops = sandboxResourceOperations(engine);
  const current = history.current;
  if (current === undefined) return;
  if (current.destroyed) interrupted(current.intent);
  const known = new Set<string>();
  for (const record of history.records.filter((r) => !r.aborted && !r.destroyed)) {
    for (const receipt of [record.service, ...Object.values(record.resources)]) {
      if (receipt === undefined) continue;
      if (receipt.spec.kind !== "container" && record !== current) continue;
      const found = await ops.inspect(receipt);
      if (found !== undefined) known.add(found.id);
      if (record !== current && found?.state !== null && found?.state !== undefined &&
        (found.state.running || found.state.restart !== "no")) unproven("A predecessor sandbox writer is running or can restart.");
    }
  }
  for (const role of SANDBOX_ROLES) {
    const receipt = current.resources[role];
    if (current.intent.resources[role] !== undefined && receipt === undefined) unproven("The current sandbox is missing a fixed resource receipt.");
    if (receipt !== undefined && receipt.spec.kind !== "container" && await ops.inspect(receipt) === undefined) {
      unproven("A current sandbox network or volume is missing.");
    }
  }
  await verifyFixedConsumers(engine, current, history.records.flatMap((r) => [r.service, ...Object.values(r.resources)]).filter((r): r is SandboxResourceReceipt => r !== undefined), true);
  const inventory = await ops.inventory(identityOf(current.intent));
  for (const [kind, ids] of [["container", inventory.containers], ["network", inventory.networks], ["volume", inventory.volumes]] as const) {
    for (const id of ids) {
      if (known.has(id)) continue;
      const found = await engine.inspect<[Record<string, string> | null]>(kind, id, [kind === "container" ? "Config.Labels" : "Labels"]);
      const role = found?.[0]?.["dev.eden.role"];
      if (role !== "worker" && role !== "workspace") unproven("The sandbox target has an unrecorded fixed resource.");
    }
  }
}

async function verifyFixedConsumers(engine: DockerEngine, record: SandboxRecord, receipts: readonly SandboxResourceReceipt[], allowLiveWorkers = false): Promise<void> {
  const ops = sandboxResourceOperations(engine);
  const containers = receipts.filter((receipt) => receipt.spec.kind === "container");
  for (const receipt of Object.values(record.resources)) {
    if (receipt.spec.kind === "container") continue;
    const fixedSpec = receipt.spec;
    const consumers = await ops.consumers(receipt);
    const eligible = containers.filter(({ spec }) => spec.kind === "container" &&
      (fixedSpec.kind === "volume" ? spec.mounts.some((mount) => mount.name === fixedSpec.name && mount.birth === fixedSpec.birth) :
        spec.networks.some((network) => network.id === receipt.id)));
    if (consumers.some((consumer) => !eligible.some((candidate) => candidate.id === consumer.id))) {
      if (receipt.spec.role === "proxy-ipc" && allowLiveWorkers) {
        for (const consumer of consumers.filter((value) => !eligible.some((candidate) => candidate.id === value.id))) {
          const labels = await engine.inspect<[Record<string, string> | null]>("container", consumer.id, ["Config.Labels"]);
          const actual = labels?.[0];
          if (actual?.["dev.eden.role"] !== "worker" || actual["dev.eden.project"] !== record.intent.projectId ||
            actual["dev.eden.instance"] !== record.intent.instance || actual["dev.eden.environment"] !== record.intent.environment ||
            actual["dev.eden.name"] !== record.intent.name) unproven("The live IPC has a foreign stopped or running consumer.");
        }
        continue;
      }
      unproven("A fixed sandbox network or ledger has an unrecorded stopped or running consumer.");
    }
  }
}

export interface SandboxApplyInput {
  readonly request: EveCliExecutionRequest;
  readonly engine: DockerEngine;
  readonly history: SandboxHistory;
  readonly candidate: EveProjectBuildCandidate;
  readonly runtimeConfig: EveRuntimeConfig;
  readonly imageId: string;
  readonly firstPort: number | undefined;
  readonly providerVersion: string;
  readonly preparedProductDigest: string;
  readonly result: DockerCandidateResult;
  readonly writer: EveGenerationStateWriter;
  readonly onPromotion: (result: DockerCandidateResult) => void;
}

export async function applySandboxTarget(input: SandboxApplyInput): Promise<{ result: DockerCandidateResult; failure?: EveCliError }> {
  return applySandboxTransaction(input);
}

export async function destroySandboxTarget(input: {
  request: EveCliExecutionRequest; engine: DockerEngine; history: SandboxHistory; checks: EvePreflightCheck[]; warnings: EvePreflightWarning[];
}): Promise<DockerDestroyResult> {
  return destroySandboxTransaction(input);
}

interface LedgerSnapshot {
  readonly digest: string;
  readonly records: number;
  readonly header: SandboxLedgerHeader;
  rows(): AsyncGenerator<SandboxSessionRow>;
}

async function* snapshotRows(path: string, egress: SandboxIntent["sandbox"]["egress"]): AsyncGenerator<SandboxSessionRow> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) unproven("The private ledger snapshot is not a restricted regular file.");
    let pending = Buffer.alloc(0);
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 8192 })) {
      const bytes = chunk as Buffer;
      let offset = 0;
      while (offset < bytes.length) {
        const newline = bytes.indexOf(10, offset);
        const part = bytes.subarray(offset, newline < 0 ? bytes.length : newline);
        if (pending.length + part.length > 8192) unproven("A ledger snapshot record exceeds its bound.");
        pending = Buffer.concat([pending, part]);
        if (newline < 0) break;
        let record: Record<string, unknown>;
        try { record = sandboxObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pending))); }
        catch { return unproven("A ledger snapshot record is malformed."); }
        if (record.type === "session") yield validateSandboxSessionRow(record.row, egress);
        else if (record.type !== "ledger" && record.type !== "complete") unproven("The ledger snapshot has an unexpected record.");
        pending = Buffer.alloc(0);
        offset = newline + 1;
      }
    }
    if (pending.length !== 0) unproven("The ledger snapshot ended mid-record.");
  } finally { await handle.close(); }
}

async function captureLedger(ctx: JournalContext, record: SandboxRecord, ledger: SandboxResourceReceipt, image: SandboxImageReceipt): Promise<LedgerSnapshot> {
  const ops = sandboxResourceOperations(ctx.engine);
  if (ledger.spec.kind !== "volume" || ledger.spec.role !== "ledger") unproven("No exact ledger volume is recorded.");
  for (const consumer of await ops.consumers(ledger)) {
    const broker = record.resources.broker;
    if (broker === undefined || consumer.id !== broker.id || consumer.running || (await ops.inspect(broker))?.state?.restart !== "no") {
      unproven("A ledger consumer is not the exact stopped, restart-disabled broker.");
    }
  }
  const probeNonce = nonce();
  const helper = await createResource(ctx, "ledger-reader", sandboxOfflineHelperSpec({
    ...containerInput(ctx.engine, identityOf(record.intent), record.intent.releaseId, image), probeNonce, operation: "inventory", volume: ledger,
  }), record.intent.generationId);
  const path = join(ctx.root, "ledger-snapshot.ndjson");
  const sessionsRoot = join(ctx.root, "sessions");
  await mkdir(sessionsRoot, { mode: 0o700 });
  await syncSandboxDirectory(ctx.root);
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const digest = createHash("sha256");
  let header: SandboxLedgerHeader | undefined;
  let records = 0;
  const write = async (value: unknown) => {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
    digest.update(bytes);
    await file.writeFile(bytes);
  };
  try {
    await sandboxEvidence(ctx.writer, "ledger-snapshot-intent", { status: "intent", ledger, helper, imageId: image.id });
    await sandboxOfflineInventory(ctx.engine, helper, {
      ...identityOf(record.intent), version: 1, engineId: ctx.engine.id, egress: record.intent.sandbox.egress,
    }, {
      async writeHeader(value) { header = value; await write(value); },
      async writeUniqueSession(row) {
        const index = await open(join(sessionsRoot, `${row.hash}.json`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await index.writeFile(`${JSON.stringify(row)}\n`); await index.sync(); } finally { await index.close(); }
        records += 1;
        await write({ type: "session", row });
      },
      async complete(value) {
        if (value.records !== records) unproven("The ledger export count changed before its durable completion.");
        await write(value);
        await file.sync();
        await syncSandboxDirectory(sessionsRoot);
        await syncSandboxDirectory(ctx.root);
      },
    });
    if (header === undefined) unproven("The ledger export did not return its identity.");
    const hash = digest.digest("hex");
    await sandboxEvidence(ctx.writer, "ledger-snapshot-verified", { status: "verified", digest: hash, records, header });
    return { digest: hash, records, header, rows: () => snapshotRows(path, record.intent.sandbox.egress) };
  } finally {
    await file.close();
    await removeResource(ctx, "ledger-reader", helper);
  }
}

const BROKER_START_MS = 10_000;

async function startedBrokerStatus(ctx: JournalContext, broker: SandboxResourceReceipt): Promise<SandboxAdminStatus> {
  const signal = AbortSignal.timeout(BROKER_START_MS);
  for (;;) {
    try {
      signal.throwIfAborted();
      return await sandboxAdmin(ctx.engine, broker, "status", undefined, signal);
    }
    catch (failure: unknown) {
      if (signal.aborted) interrupted(ctx.request);
      if (!(failure instanceof SandboxAdminUnavailable)) throw failure;
      await delay(250, undefined, { signal }).catch(() => interrupted(ctx.request));
    }
  }
}

async function adminChange(ctx: JournalContext, broker: SandboxResourceReceipt, key: string, op: "fence" | "reconcile" | "drain" | "admit" | "canaries", sessions?: readonly string[], expectedEpoch?: number): Promise<SandboxAdminStatus> {
  const before = await sandboxAdmin(ctx.engine, broker, "status");
  if (expectedEpoch !== undefined && before.epoch !== expectedEpoch) interrupted(ctx.request);
  await sandboxEvidence(ctx.writer, `${key}-intent`, { status: "intent", brokerId: broker.id, epoch: before.epoch, operation: op });
  let after: SandboxAdminStatus;
  try { after = await sandboxAdmin(ctx.engine, broker, op, sessions); }
  catch (failure: unknown) {
    if (op !== "fence" && op !== "admit") throw failure;
    after = await sandboxAdmin(ctx.engine, broker, "status");
  }
  if (after.epoch !== before.epoch + 1 ||
    (op === "admit" ? after.admission !== "open" || !after.reconciled :
      op === "canaries" ? after.admission !== "canaries" || !after.reconciled : after.admission !== "fenced") ||
    (["drain", "reconcile"].includes(op) && after.active !== 0) || (op === "reconcile" && !after.reconciled)) {
    interrupted(ctx.request);
  }
  await sandboxEvidence(ctx.writer, `${key}-verified`, { status: "verified", brokerId: broker.id, beforeEpoch: before.epoch, ...after });
  return after;
}

async function applySandboxTransaction(input: SandboxApplyInput): Promise<{ result: DockerCandidateResult; failure?: EveCliError }> {
  const { request, engine, history, candidate, runtimeConfig, writer } = input;
  const layout = dockerLayout(request);
  if (!sameHistory(history, await readSandboxHistory(layout, request, engine.id))) unproven("The sandbox history changed after preflight.");
  const previous = history.current;
  const port = previous?.intent.requestedPort ?? input.firstPort;
  if (port === undefined || candidate.dockerSandbox === undefined) unproven("The verified sandbox candidate and loopback port are missing.");
  const identity: DockerIdentity = { projectId: dockerProjectId(request.projectRoot), environment: request.environment, name: request.name,
    instance: previous?.intent.instance ?? nonce() };
  const releaseId = nonce();
  const resources: Partial<Record<SandboxFixedRole, SandboxResourcePlan>> = {};
  for (const role of SANDBOX_ROLES.filter((value) => candidate.dockerSandbox!.egress !== "none" || !["egress", "proxy", "proxy-ipc"].includes(value))) {
    const inherited = previous !== undefined && ["app", "control", "ledger", "egress"].includes(role) ? previous.resources[role] : undefined;
    resources[role] = { kind: ["app", "control", "egress"].includes(role) ? "network" : ["ledger", "proxy-ipc"].includes(role) ? "volume" : "container",
      name: sandboxResourceName(identity, role, releaseId), birth: inherited !== undefined && inherited.spec.kind !== "container" ? inherited.spec.birth :
        ["app", "broker", "proxy"].includes(role) ? null : nonce(),
      inherited: inherited === undefined ? null : { generationId: previous!.intent.generationId, receipt: inherited } };
  }
  const postgresUrl = runtimeConfig.withProtectedValues((values) => directPostgresUrl(values.WORKFLOW_POSTGRES_URL));
  const intent: SandboxIntent = { ...identity, schemaVersion: 2, target: "docker", status: "intent", engineId: engine.id,
    generationId: candidate.generationId, releaseId, reservationNonce: nonce(), sourceDigest: candidate.sourceDigest,
    outputDigest: candidate.generatedOutput.outputDigest, eveVersion: "1.7.0", workflowWorld: "@workflow/world-postgres", workflowWorldVersion: "5.5.2",
    databaseFingerprint: dockerDatabaseFingerprint(postgresUrl), runtimeVariableNames: runtimeConfig.seam.variableNames,
    imageId: input.imageId, host: "127.0.0.1", requestedPort: port, containerName: dockerResourceNames(identity, releaseId).containerName,
    priorGenerationId: previous?.intent.generationId ?? null, priorContainerId: previous?.service?.id ?? null,
    sandbox: { provider: "eden-docker", protocol: 1, egress: candidate.dockerSandbox.egress }, providerVersion: input.providerVersion,
    preparedProductDigest: input.preparedProductDigest, resources };
  await runtimeConfig.revalidate();
  await revalidateEveProjectCandidateInputs(candidate, runtimeConfigExclusion(runtimeConfig));
  const ctx: JournalContext = { request, engine, writer, root: candidate.generationRoot };
  const image = await runtimeImageInput(engine, identity, releaseId, input.imageId, intent.generationId);
  const destroyBudget = () => projectedDestroyBytes(ctx, history, resources, identity, engine, intent.sandbox.egress, image, runtimeConfig.seam.variableNames);
  if (await destroyBudget() > MAX_SANDBOX_EVIDENCE_BYTES) {
    throw dockerFailure("EVE_DOCKER_SANDBOX_LIMIT", "This update would leave the sandbox history without bounded destroy inventory capacity; the predecessor was not quiesced.",
      "Preserve the running target and private evidence. Resolve the journal capacity with the maintainer before retrying; do not delete history or ledger entries.");
  }
  await sandboxEvidence(writer, "intent", intent);
  const ops = sandboxResourceOperations(engine);
  const reservation = await reserveSandbox(ctx, intent, image);
  let record: SandboxRecord = { root: candidate.generationRoot, intent, resources: Object.fromEntries(Object.entries(resources)
    .flatMap(([role, plan]) => plan.inherited === null ? [] : [[role, plan.inherited.receipt]])), specs: {}, images: [],
    service: undefined, serviceSpec: undefined, canaryIntent: undefined, canaryProof: undefined, deployed: false, destroyed: false, aborted: false };
  let promoted: DockerCandidateResult | undefined;
  const retainedImages: DockerRetainedImage[] = [];
  let failure: EveCliError | undefined;
  let uncertainPromotion = false;
  let predecessorStopped = false;
  let quiesced = false;
  let rerunnable = false;
  try {
    const locked = await readSandboxHistory(layout, request, engine.id);
    if (!sameHistory(history, { ...locked, records: locked.records.filter((value) => value.root !== record.root) })) unproven("The sandbox history changed before reservation.");
    await requireCapabilities(engine);
    const images = await buildImages(ctx, identity, releaseId, intent.sandbox.egress !== "none");
    await sandboxEvidence(writer, "images", { images });
    record = { ...record, images };
    if (previous?.resources.broker !== undefined && (await ops.inspect(previous.resources.broker))?.state?.running) {
      await sandboxAdmin(engine, previous.resources.broker, "disk");
    } else {
      await checkTransactionDisk(ctx, identity, releaseId, imageFor(images, "broker-image"));
    }
    const probeEvidence = { engineId: engine.id, nonce: intent.reservationNonce, writer };
    await verifyEveDockerPostgres(engine.socket, request.projectRoot, input.imageId, probeEvidence, postgresUrl);
    await proveDockerDatabaseAvailable(engine, request, identity.projectId, intent.databaseFingerprint);
    await runtimeConfig.revalidate();
    await revalidateEveRuntimeCandidate(candidate);
    if (await destroyBudget() > MAX_SANDBOX_EVIDENCE_BYTES) {
      throw dockerFailure("EVE_DOCKER_SANDBOX_LIMIT", "The sandbox history no longer leaves bounded destroy inventory capacity; no writer was stopped.",
        "Preserve the running target and private evidence. Resolve the journal capacity with the maintainer before retrying; do not delete history or ledger entries.");
    }
    const retainedSessions = previous === undefined ? [] : await quiescePredecessor(ctx, previous, () => { predecessorStopped = true; });
    quiesced = previous !== undefined;
    for (const role of ["app", "control", "ledger", "egress", "proxy-ipc"] as const) {
      const plan = intent.resources[role];
      if (plan === undefined || plan.inherited !== null) continue;
      const spec = plan.kind === "network" ? sandboxNetworkSpec({ engineId: engine.id, identity, role: role as "app" | "control" | "egress",
        ...(plan.birth === null ? {} : { birth: plan.birth }) }) : sandboxVolumeSpec({ engineId: engine.id, identity,
          role: role as "ledger" | "proxy-ipc", birth: plan.birth! });
      const receipt = await createResource(ctx, role, spec, intent.generationId);
      record = { ...record, resources: { ...record.resources, [role]: receipt } };
    }
    const exact = (role: SandboxFixedRole): SandboxResourceReceipt => record.resources[role] ?? unproven("A sandbox fixed resource receipt is missing.");
    if (intent.sandbox.egress !== "none") {
      const proxy = await createResource(ctx, "proxy", sandboxProxySpec({ ...containerInput(engine, identity, releaseId, imageFor(images, "proxy-image")),
        egress: intent.sandbox.egress, network: exact("egress"), ipc: exact("proxy-ipc") }), intent.generationId);
      record = { ...record, resources: { ...record.resources, proxy } };
      await startResource(ctx, "proxy", proxy);
      await sandboxProxyReady(engine, proxy);
    }
    const token = randomBytes(32).toString("hex");
    const brokerConfig = { version: 1 as const, engineId: engine.id, ...identity, egress: intent.sandbox.egress,
      workerImageId: imageFor(images, "worker-image").id, proxyIpc: intent.sandbox.egress === "none" ? null : { birth: intent.resources["proxy-ipc"]!.birth! } };
    const broker = await createResource(ctx, "broker", sandboxBrokerSpec({ ...containerInput(engine, identity, releaseId, imageFor(images, "broker-image")),
      control: exact("control"), ledger: exact("ledger"), config: brokerConfig }), intent.generationId,
    { EDEN_SANDBOX_BROKER_TOKEN: token });
    record = { ...record, resources: { ...record.resources, broker } };
    await startResource(ctx, "broker", broker);
    const initial = await startedBrokerStatus(ctx, broker);
    if (initial.admission !== "fenced" || initial.active !== 0 || initial.reconciled) unproven("The new broker did not boot fenced and unreconciled.");
    await adminChange(ctx, broker, "broker-reconcile", "reconcile");
    await verifyFixedConsumers(engine, record, [...history.records.flatMap((value) => value.service === undefined ? [] : [value.service]),
      broker, ...(record.resources.proxy === undefined ? [] : [record.resources.proxy])]);
    await verifyInventory(engine, identity, await fixedResources(ctx, await readSandboxHistory(layout, request, engine.id)), retainedSessions, reservation);
    await sandboxEvidence(writer, "migration-intent", { status: "intent", imageId: input.imageId, predecessorQuiesced: previous !== undefined });
    await bootstrapEveDockerPostgres(engine.socket, request.projectRoot, input.imageId, probeEvidence, postgresUrl);
    await sandboxEvidence(writer, "migration-verified", { status: "verified", imageId: input.imageId });
    await runtimeConfig.revalidate();
    const values = runtimeConfig.withProtectedValues((protectedValues) => ({ ...protectedValues,
      WORKFLOW_LOCAL_BASE_URL: "http://127.0.0.1:8080", EDEN_SANDBOX_BROKER_TOKEN: token }));
    const serviceSpec = sandboxServiceSpec({ ...image, generationId: intent.generationId, databaseFingerprint: intent.databaseFingerprint,
      port, envNames: Object.keys(values).sort(), app: exact("app"), control: exact("control") });
    const service = await createResource(ctx, "service", serviceSpec, intent.generationId, values);
    record = { ...record, service, serviceSpec };
    const control = exact("control");
    await step(ctx, "service-control-attach", { service, control }, () => ops.connect(service, control.id), async () => {
      const found = await ops.inspect(service);
      return found?.state?.networkIds.includes(control.id) ? found : undefined;
    });
    await startResource(ctx, "service", service);
    await sandboxEvidence(writer, "binding", { containerId: service.id, port });
    const origin = `http://127.0.0.1:${port}`;
    await proveDockerHealth(origin);
    const canaryProof = await runTransactionCanary(ctx, record, candidate);
    await sandboxEvidence(writer, "canary-proof", canaryProof);
    await runtimeConfig.revalidate();
    await revalidateEveRuntimeCandidate(candidate);
    await revalidateEveProjectCandidateInputs(candidate, runtimeConfigExclusion(runtimeConfig));
    await verifyFixedConsumers(engine, record, [...history.records.flatMap((value) => value.service === undefined ? [] : [value.service]),
      service, broker, ...(record.resources.proxy === undefined ? [] : [record.resources.proxy])]);
    await verifyInventory(engine, identity, await fixedResources(ctx, await readSandboxHistory(layout, request, engine.id)), retainedSessions, reservation);
    if (record.resources.proxy !== undefined) await sandboxProxyReady(engine, record.resources.proxy);
    await proveDockerHealth(origin);
    if (previous?.service !== undefined && (await ops.inspect(previous.service))?.state?.running) unproven("The predecessor is serving before sandbox promotion.");
    const finalStatus = await canaryBrokerStatus(ctx, broker);
    if (finalStatus.epoch !== canaryProof.epoch || finalStatus.admission !== "fenced" || !finalStatus.reconciled || finalStatus.active !== 0) interrupted(request);
    await sandboxEvidence(writer, "deployed", { status: "deployed", containerId: service.id, port, origin });
    uncertainPromotion = true;
    try { await writer.promote(); } catch (error: unknown) {
      const observed = await readSandboxHistory(layout, request, engine.id).catch(() => undefined);
      if (observed?.current?.root !== record.root) {
        uncertainPromotion = observed === undefined || observed.pointer !== history.pointer;
        throw dockerFailure(uncertainPromotion ? "DEPLOY_INDETERMINATE" : "EVE_DEPLOY_PROMOTION_FAILED",
          "The sandbox CURRENT write was not proved promoted; no admission was attempted.", `Preserve the exact evidence and run ${sandboxDestroyCommand(request)} after resolving the recorded ownership and locks.`);
      }
      uncertainPromotion = true;
      throw error instanceof Error ? error : dockerFailure("DEPLOY_INDETERMINATE",
        "The sandbox CURRENT write is visible but its durability is not proved; the fenced candidate was preserved and no admission was attempted.",
        `Preserve the exact evidence and run ${sandboxDestroyCommand(request)} after resolving the recorded ownership and locks; do not roll back.`);
    }
    const observed = await readSandboxHistory(layout, request, engine.id);
    if (observed.current?.root !== record.root || observed.current.service?.id !== service.id) { uncertainPromotion = true; interrupted(request); }
    uncertainPromotion = false;
    promoted = { ...input.result, retainedImages, deployment: { status: "deployed", origin, container: { id: service.id, name: intent.containerName },
      network: { id: exact("app").id, name: exact("app").spec.name }, imageId: input.imageId,
      sandbox: { ...intent.sandbox, workerImageId: imageFor(images, "worker-image").id } },
    warnings: [...input.result.warnings, { id: "EVE_DOCKER_SANDBOX_NO_QUOTA", message: "Sandbox storage has low-water checks, not per-workspace disk quotas.",
      remediation: "Use a dedicated capacity-limited Docker disk when exhaustion must be bounded." }] };
    input.onPromotion(promoted);
    const admission = await adminChange(ctx, broker, "broker-admit", "admit", undefined, Number(canaryProof.epoch));
    for (const [key, receipt] of [["broker", broker], ["service", service]] as const) {
      await step(ctx, `${key}-restart`, receipt, () => ops.setRestart(receipt, "unless-stopped"), async () => {
        const found = await ops.inspect(receipt);
        return found?.state?.running === true && found.state.restart === "unless-stopped" ? found : undefined;
      });
    }
    const admitted = await sandboxAdmin(engine, broker, "status");
    if (!admitted.reconciled || admitted.admission !== "open" || admitted.epoch !== admission.epoch) interrupted(request);
    if (previous?.service !== undefined) await removeResource(ctx, "predecessor-service", previous.service);
    for (const predecessor of history.records.filter((value) => !value.destroyed && !value.aborted)) {
      const runtime = await retireDockerImage(engine, predecessor);
      if (runtime !== undefined) retainedImages.push(runtime);
      for (const receipt of predecessor.images) {
        const retained = await retireSandboxImage(engine, receipt);
        if (retained !== undefined) retainedImages.push(retained);
      }
    }
    await proveDockerHealth(origin);
  } catch (error: unknown) {
    failure = dockerRunFailure(error);
    if (promoted === undefined && !uncertainPromotion) {
      try {
        let cleanupFailed = false;
        if (record.service !== undefined) {
          await stopResource(ctx, "failed-service", record.service).catch(() => { cleanupFailed = true; });
        }
        if (record.resources.broker !== undefined && (await ops.inspect(record.resources.broker))?.state?.running) {
          try {
            await adminChange(ctx, record.resources.broker, "failed-broker-fence", "fence");
            await adminChange(ctx, record.resources.broker, "failed-broker-drain", "drain");
          } catch { cleanupFailed = true; }
        }
        if (record.resources.broker !== undefined) {
          await (cleanupFailed ? stopResource : removeResource)(ctx, "failed-broker", record.resources.broker).catch(() => { cleanupFailed = true; });
        }
        if (record.resources.proxy !== undefined) await stopResource(ctx, "failed-proxy", record.resources.proxy).catch(() => { cleanupFailed = true; });
        if (cleanupFailed) interrupted(request);
        rerunnable = quiesced && (["WORLD_MIGRATION_FAILED", "EVE_DOCKER_SANDBOX_PROBE"] as const).some((code) => code === failure?.code);
      } catch { failure = dockerFailure("DEPLOY_INDETERMINATE", "The unpromoted sandbox candidate could not be proved contained.",
        `Preserve the evidence, resolve exact ownership and locks, then run ${sandboxDestroyCommand(request)}.`); }
    } else if (promoted !== undefined) failure = dockerFailure("CLEANUP_UNVERIFIED", "The sandbox was promoted, but admission, restart or predecessor cleanup is unverified.",
      `Keep the deployed result and receipts. Resolve the exact pending step or run ${sandboxDestroyCommand(request)} after checking ownership and locks; do not roll back.`);
    else if (uncertainPromotion && failure?.code !== "DEPLOY_INDETERMINATE") failure = dockerFailure("DEPLOY_INDETERMINATE",
      "The sandbox CURRENT promotion could not be read back; the fenced candidate was preserved unchanged.",
      `Preserve the exact evidence, resolve the unreadable CURRENT history and locks, then run ${sandboxDestroyCommand(request)}; do not roll back.`);
  } finally {
    try { await removeResource(ctx, "reservation", reservation); } catch {
      const unreleased = "The exact sandbox reservation could not be proved released.";
      const resolveReservation = "resolve the reservation without stealing a lock";
      failure = uncertainPromotion
        ? dockerFailure("DEPLOY_INDETERMINATE", `${unreleased} The fenced candidate was preserved; CURRENT is unreadable or its durability is unproved.`,
          `Preserve the exact evidence, ${resolveReservation} and the recorded ownership and locks, then run ${sandboxDestroyCommand(request)}; do not roll back.`)
        : dockerFailure("CLEANUP_UNVERIFIED", unreleased,
          `Preserve the reservation evidence; ${resolveReservation} before running ${sandboxDestroyCommand(request)}.`);
    }
  }
  if (promoted === undefined) {
    const unpromoted = failure ?? dockerFailure("EVE_DEPLOYMENT_FAILED", "The sandbox candidate was not promoted.");
    throw predecessorStopped && !uncertainPromotion ? stoppedPredecessorFailure(request, unpromoted, rerunnable) : unpromoted;
  }
  return { result: promoted, ...(failure === undefined ? {} : { failure }) };
}

async function runtimeImageInput(engine: DockerEngine, identity: DockerIdentity, release: string, imageId: string, generationId: string): Promise<SandboxContainerInput> {
  const image = await engine.inspect<[string, string, string, Record<string, string> | null]>("image", imageId,
    ["ID", "Os", "Architecture", "Config.Labels"]);
  if (image?.[0] !== imageId || image[1] !== "linux" || image[2] !== "amd64" || image[3]?.["eden.eve.generation"] !== generationId) {
    unproven("The retained Eve runtime does not prove its exact Linux/amd64 image identity.");
  }
  const names = await engine.read(["image", "inspect", "--format", '{{range .Config.Env}}{{println (index (split . "=") 0)}}{{end}}', imageId]);
  const imageEnvNames = names.split("\n").sort();
  if (new Set(imageEnvNames).size !== imageEnvNames.length || imageEnvNames.some((value) =>
    !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value) || value.startsWith("EDEN_SANDBOX_") || value === "EVE_DEV")) {
    unproven("The immutable Eve image contains an unexpected sandbox runtime credential name.");
  }
  return { engineId: engine.id, identity, release, imageId, platform: "linux/amd64", imageEnvNames };
}

async function reserveSandbox(ctx: JournalContext, intent: SandboxIntent, image: SandboxContainerInput): Promise<SandboxResourceReceipt> {
  const spec = sandboxReservationSpec({ ...image, reservationNonce: intent.reservationNonce });
  if (await ctx.engine.inspect("container", spec.name, ["ID"]) !== undefined) {
    await sandboxEvidence(ctx.writer, "aborted", { status: "reservation-refused" });
    throw dockerFailure("EVE_DEPLOY_BUSY", "A daemon-wide reservation already owns this Docker selector.",
      `Resolve the exact recorded reservation without stealing it, then run ${sandboxDestroyCommand(ctx.request)} after checking ownership and the local lock.`);
  }
  return createResource(ctx, "reservation", spec, intent.generationId);
}

async function checkTransactionDisk(ctx: JournalContext, identity: DockerIdentity, release: string, image: SandboxImageReceipt): Promise<void> {
  const probeNonce = nonce();
  const volume = await createResource(ctx, "capacity-volume", sandboxVolumeSpec({ engineId: ctx.engine.id, identity,
    role: "helper", birth: nonce(), probeNonce }), "capacity");
  let helper: SandboxResourceReceipt | undefined;
  try {
    helper = await createResource(ctx, "capacity-helper", sandboxOfflineHelperSpec({ ...containerInput(ctx.engine, identity, release, image),
      probeNonce, operation: "disk", volume }), "capacity");
    await sandboxEvidence(ctx.writer, "capacity-check-intent", { helper });
    const proof = await sandboxOfflineDisk(ctx.engine, helper);
    await sandboxEvidence(ctx.writer, "capacity-check-verified", { proof });
  } finally {
    if (helper !== undefined) await removeResource(ctx, "capacity-helper", helper);
    await removeResource(ctx, "capacity-volume", volume);
  }
}

async function quiescePredecessor(ctx: JournalContext, previous: SandboxRecord, stopped: () => void): Promise<readonly SandboxSessionRow[]> {
  const { engine } = ctx;
  const ops = sandboxResourceOperations(engine);
  const broker = previous.resources.broker;
  await sandboxEvidence(ctx.writer, "quiesce-intent", { status: "intent", generationId: previous.intent.generationId,
    service: previous.service, broker, ledger: previous.resources.ledger });
  const runningBroker = broker !== undefined && (await ops.inspect(broker))?.state?.running === true;
  if (runningBroker && broker !== undefined) await adminChange(ctx, broker, "predecessor-fence", "fence");
  if (previous.service !== undefined) await stopResource(ctx, "predecessor-service", previous.service);
  stopped();
  if (runningBroker && broker !== undefined) {
    const deadline = performance.now() + 10_000;
    while ((await sandboxAdmin(engine, broker, "status")).active !== 0 && performance.now() < deadline) await delay(250);
    await adminChange(ctx, broker, "predecessor-drain", "drain");
  }
  if (broker !== undefined) await stopResource(ctx, "predecessor-broker", broker);
  const ledger = previous.resources.ledger;
  if (ledger === undefined) unproven("The predecessor has no exact ledger receipt.");
  const image = imageFor(previous.images, "broker-image");
  if (!(await inspectSandboxImage(engine, image))) unproven("The predecessor's exact offline inventory image is unavailable.");
  const snapshot = await captureLedger(ctx, previous, ledger, image);
  const identity = { version: 1 as const, engineId: engine.id, ...identityOf(previous.intent), egress: previous.intent.sandbox.egress };
  let retained = 0;
  const sessions: SandboxSessionRow[] = [];
  for await (const row of snapshot.rows()) {
    if (!["ready", "ended"].includes(row.phase)) interrupted(ctx.request);
    const inspected = await inspectSandboxSession(engine, identity, row);
    if (row.phase !== "ended") {
      if (inspected.workspace === null) interrupted(ctx.request);
      retained += 1;
      sessions.push(row);
    }
    if (retained > 64) throw dockerFailure("EVE_DOCKER_SANDBOX_LIMIT", "The predecessor exceeds the retained workspace capacity.");
    if (row.worker?.stage === "created") {
      await step(ctx, `predecessor-worker-${row.hash}-stop`, row, () => stopSandboxWorker(engine, identity, row), async () => {
        const inspected = await inspectSandboxSession(engine, identity, row);
        return inspected.worker?.running === true ? undefined : { stopped: true };
      });
      await step(ctx, `predecessor-worker-${row.hash}-remove`, row, () => removeSandboxWorker(engine, identity, row), async () => {
        const inspected = await inspectSandboxSession(engine, identity, row);
        return inspected.worker === null || inspected.worker === undefined ? { absent: true } : undefined;
      });
    }
  }
  if (broker !== undefined) await removeResource(ctx, "predecessor-broker", broker);
  if (previous.resources.proxy !== undefined) {
    await stopResource(ctx, "predecessor-proxy", previous.resources.proxy);
    await removeResource(ctx, "predecessor-proxy", previous.resources.proxy);
  }
  if (previous.resources["proxy-ipc"] !== undefined) {
    const ipc = previous.resources["proxy-ipc"];
    if ((await ops.consumers(ipc)).length !== 0) unproven("The predecessor IPC birth still has a stopped or running consumer.");
    await removeResource(ctx, "old-ipc", ipc);
  }
  await sandboxEvidence(ctx.writer, "quiesce-verified", { status: "verified", generationId: previous.intent.generationId,
    snapshotDigest: snapshot.digest, retained, writersStopped: true, brokerRemoved: true });
  return sessions;
}

async function probeAbsence(engine: DockerEngine, record: SandboxRecord): Promise<void> {
  for (const { kind, name, id } of await dockerApplyProbeReferences(record)) {
    if (await engine.inspect(kind, name, [SANDBOX_ID_FIELD[kind]]) !== undefined || (id !== undefined && await engine.inspect(kind, id, [SANDBOX_ID_FIELD[kind]]) !== undefined)) {
      unproven("A recorded Postgres connectivity or migration probe remains present.");
    }
  }
}

async function runTransactionCanary(ctx: JournalContext, record: SandboxRecord, candidate: EveProjectBuildCandidate): Promise<Record<string, unknown>> {
  const { engine } = ctx;
  const { intent, service } = record;
  const broker = record.resources.broker;
  const build = candidate.dockerSandbox?.canary;
  if (service === undefined || broker === undefined || build === undefined) throw dockerFailure("EVE_DOCKER_SANDBOX_POLICY", "The exact serving candidate lacks its compiled root canary binding.");
  const sessions: [string, string] = [`eden-canary-${randomBytes(32).toString("hex")}`, `eden-canary-${randomBytes(32).toString("hex")}`];
  const hashes = sessions.map((session) => createHash("sha256").update(JSON.stringify([intent.instance, "eden-docker", session])).digest("hex"));
  const binding = { generationId: intent.generationId, outputDigest: intent.outputDigest, preparedProductDigest: intent.preparedProductDigest, hashes };
  await sandboxEvidence(ctx.writer, "canary-intent", { status: "intent", ...binding });
  const initial = await canaryBrokerStatus(ctx, broker);
  if (!initial.reconciled || initial.admission !== "fenced" || initial.active !== 0) interrupted(ctx.request);
  await adminChange(ctx, broker, "canary-allow", "canaries", sessions);
  const witnesses: DockerSandboxCanaryWitness[] = [];
  const gatewayHelpers: SandboxResourceReceipt[] = [];
  try {
    for (const [kind, receipt, network, port] of [["eve", service, record.resources.app, 8080], ["broker", broker, record.resources.control, 17800]] as const) {
      if (network === undefined) unproven("A canary responder has no exact network receipt.");
      const addresses = await engine.inspect<[Record<string, { NetworkID: string; IPAddress: string; GlobalIPv6Address: string }> | null]>("container", receipt.id, ["NetworkSettings.Networks"]);
      const member = addresses?.[0]?.[network.spec.name];
      if (member?.NetworkID !== network.id) unproven("A canary responder moved from its recorded network.");
      const selected = [member.IPAddress, member.GlobalIPv6Address].filter((address) => isIP(address) !== 0);
      if (selected.length === 0) unproven("A canary responder has no numeric network address.");
      for (const address of selected) witnesses.push({ kind, address, port });
    }
    const database = await sandboxExec(engine, service.id, { command: ["node", "--input-type=module", "-e",
      'import {lookup} from "node:dns/promises";try{const u=new URL(process.env.WORKFLOW_POSTGRES_URL),h=u.hostname.replace(/^\\[|\\]$/g,"");const a=await lookup(h,{all:true});if(a.length<1||a.length>16)process.exit(1);process.stdout.write(JSON.stringify({version:1,addresses:a.map(x=>({address:x.address,port:Number(u.port||5432)}))})+"\\n")}catch{process.exit(1)}'],
      stdin: "", timeoutMs: 15_000, maxOutputBytes: 8192 });
    let db: Record<string, unknown>;
    try { db = sandboxObject(JSON.parse(database.stdout)); } catch { db = {}; }
    if (database.exitCode !== 0 || db.version !== 1 || !Array.isArray(db.addresses) || db.addresses.length === 0 || db.addresses.length > 16) {
      throw dockerFailure("EVE_DOCKER_SANDBOX_ISOLATION", "The live database did not provide bounded numeric witnesses.");
    }
    for (const value of db.addresses) {
      const address = sandboxObject(value);
      if (typeof address.address !== "string" || !isIP(address.address) || !Number.isInteger(address.port) || Number(address.port) < 1 || Number(address.port) > 65535) {
        throw dockerFailure("EVE_DOCKER_SANDBOX_ISOLATION", "A database witness is not a numeric endpoint.");
      }
      witnesses.push({ kind: "database", address: address.address, port: Number(address.port) });
    }
    const app = record.resources.app;
    if (app === undefined) unproven("The canary has no app bridge receipt.");
    const ipam = await engine.inspect<[readonly { Gateway?: string }[] | null]>("network", app.id, ["IPAM.Config"]);
    const gateways = (ipam?.[0] ?? []).map((value) => value.Gateway).filter((value): value is string => typeof value === "string" && isIP(value) !== 0);
    if (gateways.length < 1 || gateways.length > 2) throw dockerFailure("EVE_DOCKER_SANDBOX_ISOLATION", "The exact app bridge did not prove its gateway addresses.");
    for (const [index, address] of gateways.entries()) {
      const marker = randomBytes(32).toString("hex");
      const helper = await createResource(ctx, `gateway-${index}`, sandboxGatewayHelperSpec({
        ...containerInput(engine, identityOf(intent), intent.releaseId, imageFor(record.images, "broker-image")), probeNonce: nonce(),
      }), intent.generationId, { EDEN_SANDBOX_WITNESS_ADDRESS: address, EDEN_SANDBOX_WITNESS_NONCE: marker });
      gatewayHelpers.push(helper);
      await startResource(ctx, `gateway-${index}`, helper);
      witnesses.push({ kind: "gateway", address, port: 37817, nonce: marker });
    }
    const verdict = await runDockerSandboxCanary((id, options) => sandboxExec(engine, id, options), service.id, {
      version: 1, stage: "probe", build, sessions, nonce: randomBytes(32).toString("hex"), witnesses,
    }).catch(() => { throw dockerFailure("EVE_DOCKER_SANDBOX_PROBE", "The exact compiled-root canary did not return a bounded valid verdict."); });
    if (!verdict.ok || verdict.cleanup !== "ended") throw dockerFailure(verdict.code === "EVE_DOCKER_SANDBOX_ISOLATION" ? verdict.code : "EVE_DOCKER_SANDBOX_PROBE",
      "The compiled Eve sandbox canary did not prove behavior, isolation and lifecycle cleanup.");
  } finally {
    for (const [index, helper] of gatewayHelpers.entries()) await removeResource(ctx, `gateway-${index}`, helper);
  }
  const fenced = await adminChange(ctx, broker, "canary-fence", "fence");
  const promotion = await sandboxAdmin(engine, broker, "promotion");
  if (promotion.epoch !== fenced.epoch || !isDeepStrictEqual(promotion.canaries.map((row) => row.hash), hashes)) interrupted(ctx.request);
  const ledgerIdentity = { version: 1 as const, engineId: engine.id, ...identityOf(intent), egress: intent.sandbox.egress };
  for (const row of promotion.canaries) {
    const inspected = await inspectSandboxSession(engine, ledgerIdentity, row);
    if (inspected.worker !== null && inspected.worker !== undefined || inspected.workspace !== null && inspected.workspace !== undefined) {
      throw dockerFailure("EVE_DOCKER_SANDBOX_ISOLATION", "A canary worker or workspace survived its ended tombstone.");
    }
  }
  await probeAbsence(engine, record);
  return { status: "verified", ...binding, epoch: promotion.epoch, admission: "fenced", reconciled: true, active: 0,
    isolation: true, cleanup: true, canaries: promotion.canaries };
}

async function canaryBrokerStatus(ctx: JournalContext, broker: SandboxResourceReceipt): Promise<SandboxAdminStatus> {
  try { return await sandboxAdmin(ctx.engine, broker, "status"); }
  catch {
    await sandboxResourceOperations(ctx.engine).inspect(broker);
    throw dockerFailure("EVE_DOCKER_SANDBOX_PROBE", "The exact broker did not answer the read-only canary status probe.");
  }
}

interface DestroyInventory {
  readonly version: 1;
  readonly engineId: string;
  readonly identity: DockerIdentity;
  readonly mutation: string;
  readonly pointer: string | null;
  readonly generations: readonly string[];
  readonly snapshotDigest: string | null;
  readonly fixed: readonly SandboxResourceReceipt[];
  readonly sessions: readonly SandboxSessionRow[];
}

async function fixedResources(ctx: JournalContext, history: SandboxHistory): Promise<readonly SandboxResourceReceipt[]> {
  const selected = new Map<string, SandboxResourceReceipt>();
  const ordered: SandboxRecord[] = [];
  const append = (record: SandboxRecord) => {
    if (ordered.includes(record)) return;
    const prior = history.records.find((entry) => entry.intent.generationId === record.intent.priorGenerationId);
    if (prior !== undefined) append(prior);
    ordered.push(record);
  };
  for (const record of history.records.filter((entry) => !entry.destroyed && !entry.aborted)) append(record);
  const ops = sandboxResourceOperations(ctx.engine);
  for (const record of ordered) {
    await probeAbsence(ctx.engine, record);
    for (const [role, plan] of Object.entries(record.intent.resources)) {
      const receipt = record.resources[role as SandboxFixedRole];
      if (receipt === undefined) {
        const existing = selected.get(`${plan.kind}:${plan.name}`);
        if (existing === undefined && await ctx.engine.inspect(plan.kind, plan.name, [SANDBOX_ID_FIELD[plan.kind]]) !== undefined) {
          unproven("A planned sandbox object exists without a full local creation receipt.");
        }
        continue;
      }
      const key = `${receipt.spec.kind}:${receipt.spec.name}`;
      const older = selected.get(key);
      if (older !== undefined && older.specDigest !== receipt.specDigest) {
        const removed = await readSandboxEvidence(dockerLayout(ctx.request), record.root, "old-ipc-remove-verified.json");
        if (role !== "proxy-ipc" || sandboxObject(removed?.value).specDigest !== older.specDigest || sandboxObject(removed?.value).absent !== true) {
          unproven("A sandbox name has multiple births without an exact retirement receipt.");
        }
      }
      selected.set(key, receipt);
    }
    if (record.service !== undefined) selected.set(`container:${record.service.spec.name}`, record.service);
    else if (await ctx.engine.inspect("container", record.intent.containerName, ["ID"]) !== undefined) {
      unproven("An Eve service exists without a full local creation receipt.");
    }
    for (const key of ["capacity-volume", "capacity-helper", "ledger-reader", "ledger-empty-reader", "gateway-0", "gateway-1"]) {
      const planned = await readSandboxEvidence(dockerLayout(ctx.request), record.root, `${key}-intent.json`);
      const created = await readSandboxEvidence(dockerLayout(ctx.request), record.root, `${key}-created.json`);
      if (created !== undefined) {
        const receipt = validateSandboxResourceReceipt(created.receipt);
        if (planned?.status !== "intent" || !isDeepStrictEqual(planned.spec, receipt.spec) || receipt.spec.engineId !== ctx.engine.id ||
          !isDeepStrictEqual(receipt.spec.identity, identityOf(record.intent))) unproven("An auxiliary sandbox receipt has disputed lineage.");
        const removed = await readSandboxEvidence(dockerLayout(ctx.request), record.root, `${key}-remove-verified.json`);
        if (removed !== undefined) {
          if (await ops.inspect(receipt) !== undefined) unproven("An auxiliary object reappeared after verified removal.");
        } else selected.set(`${receipt.spec.kind}:${receipt.spec.name}`, receipt);
      } else if (planned !== undefined) {
        const spec = validateSandboxResourceSpec(planned.spec);
        if (await ctx.engine.inspect(spec.kind, spec.name, [SANDBOX_ID_FIELD[spec.kind]]) !== undefined) {
          unproven("An auxiliary sandbox object has no full creation receipt.");
        }
      }
    }
  }
  return [...selected.values()];
}

/**
 * The largest destroy inventory this target could have to seal. It sizes one
 * receipt for every fixed object the history already holds plus every object
 * the pending generation may create, including the helpers an interrupted
 * attempt leaves behind, and reserves the same per-session bound destroy does.
 * Placeholders are sized, never written: they are not creation evidence.
 */
async function projectedDestroyBytes(ctx: JournalContext, history: SandboxHistory, plans: Partial<Readonly<Record<SandboxFixedRole, SandboxResourcePlan>>>,
  identity: DockerIdentity, engine: DockerEngine, egress: SandboxIntent["sandbox"]["egress"], runtime: SandboxContainerInput, envNames: readonly string[]): Promise<number> {
  const fixed = await fixedResources(ctx, history);
  const existing = new Set(fixed.map((receipt) => `${receipt.spec.kind}:${receipt.spec.name}`));
  const projected: SandboxResourceReceipt[] = [...fixed];
  const zeroId = "0".repeat(64), zeroHash = "0".repeat(64), release = nonce();
  const receiptOf = (spec: SandboxResourceSpec, id = spec.kind === "volume" ? spec.name : zeroId): SandboxResourceReceipt => {
    const key = `${spec.kind}:${spec.name}`;
    if (existing.has(key)) return fixed.find((receipt) => `${receipt.spec.kind}:${receipt.spec.name}` === key)!;
    existing.add(key);
    const receipt = { version: 1 as const, spec, specDigest: sandboxSpecDigest(spec), id,
      state: spec.kind === "container" ? { running: false, restart: "no" as const, networkIds: spec.networks.map((net) => net.id) } : null };
    projected.push(receipt);
    return receipt;
  };
  const recorded = history.records.flatMap((record) => record.images);
  const baseEnvNames = (role: "broker-image" | "proxy-image") => recorded.find((image) => image.spec.role === role)?.envNames ?? ["NODE_VERSION", "PATH", "YARN_VERSION"];
  const input = { engineId: engine.id, identity, release, imageId: "sha256:" + zeroHash, platform: "linux/amd64" as const, imageEnvNames: baseEnvNames("broker-image") };
  const latest = (role: SandboxFixedRole) => history.records.flatMap((record) => record.intent.instance === identity.instance && record.resources[role] !== undefined
    ? [record.resources[role]!] : []).at(-1);
  const network = (role: "app" | "control" | "egress") => receiptOf(sandboxNetworkSpec({ engineId: engine.id, identity, role,
    ...(role === "app" ? {} : { birth: nonce() }) }), latest(role)?.id);
  const volume = (role: "ledger" | "proxy-ipc") => receiptOf(sandboxVolumeSpec({ engineId: engine.id, identity, role, birth: nonce() }), latest(role)?.id);
  const egressNetwork = egress === "none" ? undefined : network("egress");
  const ipc = egress === "none" ? undefined : volume("proxy-ipc");
  const ledger = plans.ledger === undefined ? latest("ledger") ?? undefined : volume("ledger");
  const app = network("app"), control = network("control");
  if (egressNetwork !== undefined && ipc !== undefined && egress !== "none") {
    receiptOf(sandboxProxySpec({ ...input, imageEnvNames: baseEnvNames("proxy-image"), egress, network: egressNetwork, ipc }));
  }
  if (ledger !== undefined) receiptOf(sandboxBrokerSpec({ ...input, control, ledger, config: { version: 1, engineId: engine.id, ...identity, egress,
    workerImageId: "sha256:" + zeroHash, proxyIpc: ipc === undefined ? null : { birth: nonce() } } }));
  receiptOf(sandboxServiceSpec({ ...runtime, release, generationId: "docker-" + zeroHash.slice(0, 32), databaseFingerprint: zeroHash, port: 65535,
    envNames: ["EDEN_SANDBOX_BROKER_TOKEN", "EDEN_SANDBOX_BROKER_URL", "WORKFLOW_LOCAL_BASE_URL", ...envNames], app, control }));
  const helperVolume = ledger ?? volume("ledger");
  const diskNonce = nonce();
  const diskVolume = receiptOf(sandboxVolumeSpec({ engineId: engine.id, identity, role: "helper", birth: nonce(), probeNonce: diskNonce }));
  for (const spec of [
    sandboxOfflineHelperSpec({ ...input, probeNonce: diskNonce, operation: "disk", volume: diskVolume }),
    sandboxOfflineHelperSpec({ ...input, probeNonce: nonce(), operation: "inventory", volume: helperVolume }),
    sandboxOfflineHelperSpec({ ...input, probeNonce: nonce(), operation: "empty", volume: helperVolume }),
    sandboxGatewayHelperSpec({ ...input, probeNonce: nonce() }), sandboxGatewayHelperSpec({ ...input, probeNonce: nonce() }),
  ]) receiptOf(spec);
  const reservation = sandboxReservationSpec({ ...input, reservationNonce: nonce() });
  const inventory = { version: 1, engineId: engine.id, identity, mutation: nonce(), pointer: history.pointer ?? null,
    generations: [...history.records.filter((record) => !record.destroyed).map((record) => record.intent.generationId), "docker-" + zeroHash.slice(0, 32)].sort(),
    snapshotDigest: zeroHash, fixed: [...projected, { version: 1, spec: reservation, specDigest: sandboxSpecDigest(reservation), id: zeroId,
      state: { running: false, restart: "no", networkIds: [] } }], sessions: [] };
  return Buffer.byteLength(`${JSON.stringify(inventory)}\n`) + 66 * 8193;
}

async function verifyInventory(engine: DockerEngine, identity: DockerIdentity, fixed: readonly SandboxResourceReceipt[], sessions: readonly SandboxSessionRow[], reservation?: SandboxResourceReceipt): Promise<void> {
  const ops = sandboxResourceOperations(engine);
  const inventory = await ops.inventory(identity);  const containers = new Set(fixed.filter((r) => r.spec.kind === "container").map((r) => r.id));
  const networks = new Set(fixed.filter((r) => r.spec.kind === "network").map((r) => r.id));
  const volumes = new Set(fixed.filter((r) => r.spec.kind === "volume").map((r) => r.id));
  if (reservation !== undefined) containers.add(reservation.id);
  for (const row of sessions) {
    if (row.worker?.stage === "created" && row.worker.id !== null) containers.add(row.worker.id);
    if (row.volume === "created") volumes.add(`eden-docker-workspace-${dockerTargetKey(identity.environment, identity.name)}-${identity.instance}-${row.hash}`);
  }
  if (inventory.containers.some((id) => !containers.has(id)) || inventory.networks.some((id) => !networks.has(id)) || inventory.volumes.some((id) => !volumes.has(id))) {
    unproven("The target contains an unrecorded object; no label-based deletion is permitted.");
  }
  for (const receipt of fixed) await ops.inspect(receipt);
  await engine.assertPinned();
}

async function readSnapshotDigest(ctx: JournalContext, expected: string): Promise<void> {
  const file = await open(join(ctx.root, "ledger-snapshot.ndjson"), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) unproven("The destroy snapshot is not a private regular file.");
    const digest = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk as Buffer);
    if (digest.digest("hex") !== expected) unproven("The immutable destroy ledger snapshot changed.");
  } finally { await file.close(); }
}

async function captureEmptyLedger(ctx: JournalContext, record: SandboxRecord, ledger: SandboxResourceReceipt, image: SandboxImageReceipt): Promise<string> {
  const startIntent = await readSandboxEvidence(dockerLayout(ctx.request), record.root, "broker-start-intent.json");
  if (startIntent !== undefined || record.intent.resources.ledger?.inherited !== null) interrupted(ctx.request);
  const helper = await createResource(ctx, "ledger-empty-reader", sandboxOfflineHelperSpec({
    ...containerInput(ctx.engine, identityOf(record.intent), record.intent.releaseId, image), probeNonce: nonce(), operation: "empty", volume: ledger,
  }), record.intent.generationId);
  try {
    await sandboxEvidence(ctx.writer, "ledger-snapshot-intent", { status: "intent", ledger, helper, imageId: image.id, empty: true });
    await sandboxOfflineEmpty(ctx.engine, helper);
    const text = `${JSON.stringify({ type: "empty-ledger", version: 1, engineId: ctx.engine.id, ledger })}\n${JSON.stringify({ type: "complete", records: 0 })}\n`;
    await ctx.writer.writeEvidence("ledger-snapshot.ndjson", text);
    const digest = createHash("sha256").update(text).digest("hex");
    await sandboxEvidence(ctx.writer, "ledger-snapshot-verified", { status: "verified", empty: true, digest, records: 0 });
    return digest;
  } finally { await removeResource(ctx, "ledger-empty-reader", helper); }
}

async function destroySandboxTransaction(input: {
  request: EveCliExecutionRequest; engine: DockerEngine; history: SandboxHistory; checks: EvePreflightCheck[]; warnings: EvePreflightWarning[];
}): Promise<DockerDestroyResult> {
  const { request, engine, history, checks, warnings } = input;
  const layout = dockerLayout(request);
  const records = history.records.filter((record) => !record.aborted);
  const preparations = await checkSandboxPreparations({ request, engine, recover: true });
  const retainedImages = preparations.retainedImages;
  const emit = (status: "destroyed" | "absent"): DockerDestroyResult => ({ command: "eden destroy", ok: true, target: "docker",
    environment: request.environment, name: request.name, checks, warnings, status, retainedImages });
  const retireImages = async () => {
    for (const record of records) {
      const runtime = await retireDockerImage(engine, record);
      if (runtime !== undefined) retainedImages.push(runtime);
      for (const receipt of record.images) {
        const retained = await retireSandboxImage(engine, receipt);
        if (retained !== undefined) retainedImages.push(retained);
      }
    }
  };
  if (records.length === 0 && preparations.identity !== undefined) {
    await verifyInventory(engine, preparations.identity, [], []);
    return emit(preparations.removed ? "destroyed" : "absent");
  }
  if (records.length === 0) unproven("No exact sandbox creation receipt or prior destruction proves ownership of this target.");
  const current = history.current ?? records.find((record) => !record.destroyed) ?? records[0]!;
  const identity = identityOf(current.intent);
  const ops = sandboxResourceOperations(engine);
  const outstanding: { root: string; intent: Record<string, unknown>; inventory: Record<string, unknown> | undefined }[] = [];
  const tails: { root: string; intent: Record<string, unknown>; inventory: Record<string, unknown> | undefined; records: readonly SandboxRecord[] }[] = [];
  for (const root of await sandboxJournalEntries(layout, "destroys")) {
    const intent = await readSandboxEvidence(layout, root, "intent.json");
    const finished = await readSandboxEvidence(layout, root, "finished.json");
    if (intent === undefined || intent.schemaVersion !== 2 || intent.operation !== "destroy" || intent.engineId !== engine.id ||
      !records.some((record) => isDeepStrictEqual(intent.identity, identityOf(record.intent)))) unproven("A sandbox destroy journal has an unsupported identity.");
    if (finished === undefined) {
      const matching = records.filter((record) => isDeepStrictEqual(intent.identity, identityOf(record.intent)));
      const inventory = await readSandboxEvidence(layout, root, "inventory.json");
      if (matching.every((record) => record.destroyed) &&
        (history.pointer === undefined || history.current?.intent.instance !== matching[0]!.intent.instance)) {
        tails.push({ root, intent, inventory, records: matching });
        continue;
      }
      if (!isDeepStrictEqual(intent.identity, identity)) unproven("Another sandbox instance has an unfinished destroy journal.");
      outstanding.push({ root, intent, inventory });
    } else if (finished.status !== "destroyed" || finished.mutation !== intent.mutation) unproven("A sandbox destroy completion has a disputed nonce.");
  }
  if (outstanding.length > 1) interrupted(request);
  const finishTails = async () => {
    for (const tail of tails) await finishDestroyedSandboxJournal({ request, engine, root: tail.root,
      writer: sandboxGenerationWriter(layout, tail.root) }, tail.intent, tail.inventory, tail.records);
  };
  if (records.every((record) => record.destroyed) && history.pointer === undefined) {
    const ctx = { request, engine, writer: sandboxGenerationWriter(layout, current.root), root: current.root };
    const fixed = await fixedResources(ctx, { ...history, records: records.map((record) => ({ ...record, destroyed: false })) });
    for (const receipt of fixed) if (await ops.inspect(receipt) !== undefined) unproven("A destroyed sandbox resource reappeared.");
    await verifyInventory(engine, identity, [], []);
    await finishTails();
    await retireImages();
    return emit("absent");
  }
  const image = await runtimeImageInput(engine, identity, nonce(), current.intent.imageId, current.intent.generationId);
  const reservationNonce = nonce();
  const reservationSpec = sandboxReservationSpec({ ...image, reservationNonce });
  if (await engine.inspect("container", reservationSpec.name, ["ID"]) !== undefined) throw dockerFailure("EVE_DEPLOY_BUSY", "The sandbox target has an existing daemon reservation.",
    `Resolve its exact evidence without stealing it, then run ${sandboxDestroyCommand(request)}.`);
  let root: string;
  let writer: EveGenerationStateWriter;
  let mutation: string;
  let saved: Record<string, unknown> | undefined;
  let plannedFixed: readonly SandboxResourceReceipt[] | undefined;
  if (outstanding[0] !== undefined) {
    ({ root, inventory: saved } = outstanding[0]);
    mutation = String(outstanding[0].intent.mutation);
    if (!/^[a-f0-9]{32}$/u.test(mutation) || saved === undefined) interrupted(request);
    writer = sandboxGenerationWriter(layout, root);
  } else {
    mutation = nonce();
    plannedFixed = await fixedResources({ request, engine, root: current.root, writer: sandboxGenerationWriter(layout, current.root) }, history);
    const boundedInventory = { version: 1, engineId: engine.id, identity, mutation, pointer: history.pointer ?? null,
      generations: records.filter((record) => !record.destroyed).map((record) => record.intent.generationId).sort(),
      snapshotDigest: "f".repeat(64), fixed: plannedFixed, sessions: [] };
    if (Buffer.byteLength(`${JSON.stringify(boundedInventory)}\n`) + 66 * 8193 > MAX_SANDBOX_EVIDENCE_BYTES) {
      throw dockerFailure("EVE_DOCKER_SANDBOX_LIMIT", "The sandbox history does not leave bounded destroy inventory capacity; no writer was stopped.",
        "Preserve the running target and private evidence. Resolve the journal capacity with the maintainer before retrying the internal destroy; do not delete history or ledger entries.");
    }
    const created = await createSandboxJournal(layout, "destroys", mutation, { schemaVersion: 2, operation: "destroy", status: "intent",
      engineId: engine.id, identity, mutation, pointer: history.pointer ?? null,
      generations: records.filter((record) => !record.destroyed).map((record) => record.intent.generationId).sort() });
    ({ root, writer } = created);
  }
  const ctx: JournalContext = { request, engine, root, writer };
  const reservationKey = `destroy-reservation-${reservationNonce}`;
  const reservation = await createResource(ctx, reservationKey, reservationSpec, current.intent.generationId);
  let inventory: DestroyInventory;
  let complete = false;
  try {
    if (!sameHistory(history, await readSandboxHistory(layout, request, engine.id))) unproven("The sandbox history changed before destroy acquired its reservation.");
    if (saved !== undefined) {
      inventory = await validateDestroyInventory(saved, ctx, identity, mutation, history);
      await validateDestroySnapshot(ctx, inventory, records);
      if (history.pointer !== undefined && history.pointer !== inventory.pointer) unproven("CURRENT changed after the destroy inventory was sealed.");
      for (const receipt of inventory.fixed.filter((r) => r.spec.kind === "container")) {
        const actual = await ops.inspect(receipt);
        if (actual !== undefined && (actual.state?.running || actual.state?.restart !== "no")) unproven("A destroy writer restarted after its inventory was sealed.");
      }
    } else {
      const fixed = plannedFixed;
      if (fixed === undefined) interrupted(request);
      await sandboxEvidence(writer, "quiesce-intent", { status: "intent", fixed });
      for (const receipt of fixed.filter((value) => value.spec.kind === "container" && value.spec.role === "broker")) {
        if ((await ops.inspect(receipt))?.state?.running) {
          await adminChange(ctx, receipt, `destroy-fence-${receipt.id}`, "fence").catch(() => undefined);
        }
      }
      for (const receipt of fixed.filter((value) => value.spec.kind === "container")) await stopResource(ctx, `quiesce-${receipt.id}`, receipt);
      for (const receipt of fixed.filter((value) => value.spec.kind === "container" && ["broker", "helper"].includes(value.spec.role))) await removeResource(ctx, `quiesce-${receipt.id}`, receipt);
      await sandboxEvidence(writer, "quiesce-verified", { status: "verified", writersStopped: true });
      const ledger = fixed.find((receipt) => receipt.spec.role === "ledger");
      const sessions: SandboxSessionRow[] = [];
      let snapshotDigest: string | null = null;
      if (ledger !== undefined && await ops.inspect(ledger) !== undefined) {
        let selected: { record: SandboxRecord; image: SandboxImageReceipt } | undefined;
        for (const record of [current, ...records.filter((value) => value !== current)]) {
          if (record.resources.ledger?.specDigest !== ledger.specDigest) continue;
          const image = record.images.find((receipt) => receipt.spec.role === "broker-image");
          if (image !== undefined && await inspectSandboxImage(engine, image)) { selected = { record, image }; break; }
        }
        if (selected === undefined) unproven("No exact recorded offline reader image is available for this ledger.");
        const { record, image: brokerImage } = selected;
        const neverRan = record.resources.ledger?.spec.kind === "volume" && record.intent.resources.ledger?.inherited === null &&
          await readSandboxEvidence(layout, record.root, "broker-start-intent.json") === undefined;
        if (neverRan) snapshotDigest = await captureEmptyLedger(ctx, record, ledger, brokerImage);
        else {
          const snapshot = await captureLedger(ctx, record, ledger, brokerImage);
          snapshotDigest = snapshot.digest;
          const ledgerIdentity = { version: 1 as const, engineId: engine.id, ...identity, egress: record.intent.sandbox.egress };
          for await (const row of snapshot.rows()) {
            const inspected = await inspectSandboxSession(engine, ledgerIdentity, row);
            if (inspected.worker !== null || inspected.workspace !== null) sessions.push(row);
            if (sessions.length > 66) throw dockerFailure("EVE_DOCKER_SANDBOX_LIMIT", "The ledger exceeds its bounded retained resource inventory.");
          }
        }
      } else if (ledger !== undefined) {
        unproven("The ledger is absent without a complete earlier destroy snapshot and absence trail.");
      }
      await verifyInventory(engine, identity, fixed, sessions, reservation);
      inventory = { version: 1, engineId: engine.id, identity, mutation, pointer: history.pointer ?? null,
        generations: records.filter((record) => !record.destroyed).map((record) => record.intent.generationId).sort(), snapshotDigest, fixed, sessions };
      await sandboxEvidence(writer, "inventory", inventory);
      await validateDestroySnapshot(ctx, inventory, records);
    }
    const inventoryDigest = sandboxDigest(inventory);
    const ledgerIdentity = { version: 1 as const, engineId: engine.id, ...identity, egress: await sealedLedgerEgress(ctx, inventory, records) };
    for (const row of inventory.sessions) {
      await step(ctx, `session-${row.hash}-worker-stop`, row, () => stopSandboxWorker(engine, ledgerIdentity, row), async () => {
        const inspected = await inspectSandboxSession(engine, ledgerIdentity, row);
        return inspected.worker?.running === true ? undefined : { stopped: true };
      });
      await step(ctx, `session-${row.hash}-worker-remove`, row, () => removeSandboxWorker(engine, ledgerIdentity, row), async () => {
        const inspected = await inspectSandboxSession(engine, ledgerIdentity, row);
        return inspected.worker === null ? { absent: true } : undefined;
      });
      await step(ctx, `session-${row.hash}-workspace-remove`, row, () => removeSandboxWorkspace(engine, ledgerIdentity, row), async () => {
        const inspected = await inspectSandboxSession(engine, ledgerIdentity, row);
        return inspected.workspace === null ? { absent: true } : undefined;
      });
    }
    const ledger = inventory.fixed.find((receipt) => receipt.spec.role === "ledger");
    for (const kind of ["container", "network", "volume"] as const) {
      for (const receipt of inventory.fixed.filter((value) => value.spec.kind === kind && value !== ledger)) {
        if (kind !== "container" && (await ops.consumers(receipt)).length !== 0) unproven("A sandbox dependency still has a stopped or running consumer.");
        await removeResource(ctx, `object-${receipt.specDigest}`, receipt);
      }
    }
    for (const receipt of inventory.fixed.filter((value) => value !== ledger)) if (await ops.inspect(receipt) !== undefined) unproven("A non-ledger sandbox object remains before ledger deletion.");
    if (ledger !== undefined) {
      if (inventory.snapshotDigest === null) unproven("Ledger deletion has no complete durable snapshot.");
      await readSnapshotDigest(ctx, inventory.snapshotDigest);
      if ((await ops.consumers(ledger)).length !== 0) unproven("The ledger still has a stopped or running consumer.");
      await removeResource(ctx, `object-${ledger.specDigest}`, ledger);
    }
    await verifyInventory(engine, identity, [], [], reservation);
    for (const receipt of inventory.fixed) if (await ops.inspect(receipt) !== undefined) unproven("The exact sandbox target is not absent after destroy.");
    for (const record of records.filter((value) => inventory.generations.includes(value.intent.generationId))) {
      const existing = await readSandboxEvidence(layout, record.root, "destroyed.json");
      const receipt = { status: "destroyed", instance: identity.instance, mutation, inventoryDigest };
      if (existing === undefined) await sandboxEvidence(sandboxGenerationWriter(layout, record.root), "destroyed", receipt);
      else if (!isDeepStrictEqual(existing, receipt)) unproven("A sandbox destruction receipt disagrees with its immutable inventory.");
    }
    await clearDestroyedSandboxPointer(ctx, inventory.pointer, inventoryDigest);
    complete = true;
  } finally { await removeResource(ctx, reservationKey, reservation); }
  if (!complete) interrupted(request);
  await finishTails();
  await retireImages();
  await sandboxEvidence(writer, "finished", { status: "destroyed", mutation });
  checks.push(check("DOCKER-OWNERSHIP", "passed", inventory.fixed.some((receipt) => receipt.spec.role === "ledger")
    ? "The complete private ledger snapshot and exact resource receipts prove the target absent; the ledger was removed last."
    : "The exact resource receipts and an empty target inventory prove the target absent; no ledger was ever created."));
  return emit("destroyed");
}

async function finishDestroyedSandboxJournal(ctx: JournalContext, intent: Record<string, unknown>,
  saved: Record<string, unknown> | undefined, records: readonly SandboxRecord[]): Promise<void> {
  if (saved === undefined || typeof intent.mutation !== "string" || !/^[a-f0-9]{32}$/u.test(intent.mutation)) interrupted(ctx.request);
  const identity = identityOf(records[0]!.intent);
  const inventory = await validateDestroyInventory(saved, ctx, identity, intent.mutation, { records, current: undefined, pointer: undefined });
  const digest = sandboxDigest(inventory);
  for (const generation of inventory.generations) {
    const record = records.find((value) => value.intent.generationId === generation);
    const receipt = record === undefined ? undefined : await readSandboxEvidence(dockerLayout(ctx.request), record.root, "destroyed.json");
    if (record?.destroyed !== true || !isDeepStrictEqual(receipt, {
      status: "destroyed", instance: identity.instance, mutation: inventory.mutation, inventoryDigest: digest,
    })) unproven("The unfinished destroy has no matching generation destruction receipt.");
  }
  await validateDestroySnapshot(ctx, inventory, records);
  const ops = sandboxResourceOperations(ctx.engine);
  for (const receipt of inventory.fixed) if (await ops.inspect(receipt) !== undefined) unproven("An unfinished destroyed resource reappeared.");
  const ledgerIdentity = { version: 1 as const, engineId: ctx.engine.id, ...identity, egress: await sealedLedgerEgress(ctx, inventory, records) };
  for (const row of inventory.sessions) {
    const actual = await inspectSandboxSession(ctx.engine, ledgerIdentity, row);
    if (actual.worker !== null || actual.workspace !== null) unproven("An unfinished destroyed session resource reappeared.");
  }
  await verifyInventory(ctx.engine, identity, [], []);
  await clearDestroyedSandboxPointer(ctx, inventory.pointer, digest, true);
  await sandboxEvidence(ctx.writer, "finished", { status: "destroyed", mutation: inventory.mutation });
}

/**
 * The egress of the generation whose ledger a sealed destroy inventory
 * reads. A target history can mix egress values across destroyed and fresh
 * instances, so the globally first record is never the authority. The
 * sealed ledger receipt, the exact ledger snapshot reader and the inventory's
 * own generation set must all name one generation.
 */
async function sealedLedgerEgress(ctx: JournalContext, inventory: Pick<DestroyInventory, "fixed" | "generations" | "sessions">, records: readonly SandboxRecord[]): Promise<SandboxIntent["sandbox"]["egress"]> {
  const layout = dockerLayout(ctx.request);
  const ledger = inventory.fixed.find((receipt) => receipt.spec.role === "ledger");
  const intent = await readSandboxEvidence(layout, ctx.root, "ledger-snapshot-intent.json");
  const reader = intent === undefined ? undefined : validateSandboxResourceReceipt(intent.helper);
  const candidates = records.filter((record) => inventory.generations.includes(record.intent.generationId) &&
    (ledger === undefined ? Object.keys(record.resources).length === 0 && record.service === undefined :
      record.resources.ledger?.specDigest === ledger.specDigest) &&
    (reader === undefined || (reader.spec.kind === "container" &&
      record.images.some((image) => image.id === (reader.spec as SandboxContainerSpec).imageId))));
  const egress = new Set(candidates.map((record) => record.intent.sandbox.egress));
  if (ledger === undefined && inventory.sessions.length === 0) return "none";
  if (candidates.length === 0 || egress.size !== 1) unproven("The sealed destroy inventory has no single ledger lineage for its session rows.");
  return candidates[0]!.intent.sandbox.egress;
}

async function clearDestroyedSandboxPointer(ctx: JournalContext, pointer: string | null, inventoryDigest: string, allowLaterPointer = false): Promise<void> {
  await clearSandboxPointer(ctx, pointer, inventoryDigest, allowLaterPointer).catch((failure: unknown) => {
    if (!(failure instanceof EveCliError)) return interrupted(ctx.request);
    throw failure;
  });
}

async function clearSandboxPointer(ctx: JournalContext, pointer: string | null, inventoryDigest: string, allowLaterPointer: boolean): Promise<void> {
  const layout = dockerLayout(ctx.request);
  const plan = { version: 1, status: "intent", engineId: ctx.engine.id, subject: { pointer, inventoryDigest } };
  const proof = { version: 1, status: "verified", engineId: ctx.engine.id, intentDigest: sandboxDigest(plan), value: { absent: true } };
  const existing = await readSandboxEvidence(layout, ctx.root, "current-clear-intent.json");
  const verified = await readSandboxEvidence(layout, ctx.root, "current-clear-verified.json", true);
  if (existing !== undefined && !isDeepStrictEqual(existing, plan) ||
    verified !== undefined && (existing === undefined || !isDeepStrictEqual(verified, proof))) {
    unproven("The sandbox CURRENT clear disagrees with its immutable absence evidence.");
  }
  if (existing === undefined) await sandboxEvidence(ctx.writer, "current-clear-intent", plan);
  if (verified !== undefined && allowLaterPointer) {
    await syncSandboxDirectory(ctx.root);
    return;
  }
  const observed = await readEveTargetPointerStrict(layout.targetRoot);
  if (observed !== undefined && (observed !== pointer || verified !== undefined)) unproven("CURRENT changed or reappeared after the destroy clear.");
  if (observed !== undefined) {
    const outcome = await eveTargetStateWriter(layout).clear(observed, true);
    if (outcome !== "ok" && await readEveTargetPointerStrict(layout.targetRoot) !== undefined) {
      throw dockerFailure("EVE_DESTROY_POINTER_UNCLEARED", "The exact absent sandbox CURRENT could not be cleared.");
    }
  }
  await syncSandboxDirectory(layout.targetRoot);
  const remaining = await readEveTargetPointerStrict(layout.targetRoot).catch((failure: unknown) => {
    if (failure instanceof EveCliError) throw dockerFailure("DEPLOY_INDETERMINATE", failure.message, failure.remediation);
    throw failure;
  });
  if (remaining !== undefined) interrupted(ctx.request);
  if (verified === undefined) await sandboxEvidence(ctx.writer, "current-clear-verified", proof);
}

async function validateDestroyInventory(raw: Record<string, unknown>, ctx: JournalContext, identity: DockerIdentity, mutation: string, history: SandboxHistory): Promise<DestroyInventory> {
  const records = history.records.filter((record) => !record.aborted);
  const intent = await readSandboxEvidence(dockerLayout(ctx.request), ctx.root, "intent.json");
  if (raw.version !== 1 || raw.engineId !== ctx.engine.id || !isDeepStrictEqual(raw.identity, identity) || raw.mutation !== mutation ||
    (raw.pointer !== null && typeof raw.pointer !== "string") || !Array.isArray(raw.generations) || !raw.generations.every((generation) =>
      records.some((record) => record.intent.generationId === generation)) ||
    (raw.snapshotDigest !== null && (typeof raw.snapshotDigest !== "string" || !/^[a-f0-9]{64}$/u.test(raw.snapshotDigest))) ||
    !Array.isArray(raw.fixed) || !Array.isArray(raw.sessions) || raw.sessions.length > 66) unproven("The immutable destroy inventory has disputed identity or shape.");
  for (const value of raw.fixed) {
    const receipt = validateSandboxResourceReceipt(value);
    if (receipt.spec.engineId !== ctx.engine.id || !isDeepStrictEqual(receipt.spec.identity, identity)) unproven("The destroy removal set contains a foreign receipt.");
  }
  const sealed = { fixed: raw.fixed as readonly SandboxResourceReceipt[], generations: raw.generations as readonly string[], sessions: raw.sessions as readonly SandboxSessionRow[] };
  for (const value of sealed.sessions) validateSandboxSessionRow(value, await sealedLedgerEgress(ctx, sealed, records));
  if (intent?.pointer !== raw.pointer || !isDeepStrictEqual(intent.generations, raw.generations) || new Set(raw.generations).size !== raw.generations.length ||
    new Set(raw.sessions.map((value) => sandboxObject(value).hash)).size !== raw.sessions.length) unproven("The destroy inventory differs from its exact original intent.");
  const generations = raw.generations;
  const fixed = await fixedResources(ctx, { ...history, records: history.records.map((record) =>
    generations.includes(record.intent.generationId) ? { ...record, destroyed: false } : record) });
  if (!isDeepStrictEqual(raw.fixed, fixed)) unproven("The destroy inventory does not match immutable generation and auxiliary creation receipts.");
  return raw as unknown as DestroyInventory;
}

async function validateDestroySnapshot(ctx: JournalContext, inventory: DestroyInventory, records: readonly SandboxRecord[]): Promise<void> {
  const layout = dockerLayout(ctx.request);
  const ledger = inventory.fixed.find((receipt) => receipt.spec.role === "ledger");
  if (ledger === undefined) {
    if (inventory.snapshotDigest !== null || inventory.sessions.length !== 0) unproven("A sandbox without a ledger has session deletion authority.");
    return;
  }
  const verified = await readSandboxEvidence(layout, ctx.root, "ledger-snapshot-verified.json");
  const intent = await readSandboxEvidence(layout, ctx.root, "ledger-snapshot-intent.json");
  const helper = intent === undefined ? undefined : validateSandboxResourceReceipt(intent.helper);
  if (inventory.snapshotDigest === null || verified?.status !== "verified" || verified.digest !== inventory.snapshotDigest ||
    intent?.status !== "intent" || !isDeepStrictEqual(intent.ledger, ledger) || helper?.spec.kind !== "container" ||
    helper.spec.role !== "helper" || !["inventory", "empty"].includes(helper.spec.operation) || helper.spec.imageId !== intent.imageId ||
    helper.spec.engineId !== ctx.engine.id || !isDeepStrictEqual(helper.spec.identity, inventory.identity) ||
    helper.spec.mounts.length !== 1 || helper.spec.mounts[0]?.name !== ledger.spec.name || !helper.spec.mounts[0].readOnly || !helper.spec.mounts[0].noCopy) {
    unproven("The destroy snapshot has no exact complete reader and ledger evidence.");
  }
  const helperKey = verified.empty === true ? "ledger-empty-reader" : "ledger-reader";
  const helperCreated = await readSandboxEvidence(layout, ctx.root, `${helperKey}-created.json`);
  const helperRemoved = await readSandboxEvidence(layout, ctx.root, `${helperKey}-remove-verified.json`);
  if (!isDeepStrictEqual(helperCreated?.receipt, helper) || sandboxObject(helperRemoved?.value).absent !== true ||
    sandboxObject(helperRemoved?.value).id !== helper.id || await sandboxResourceOperations(ctx.engine).inspect(helper) !== undefined) {
    unproven("The exact destroy snapshot reader was not proved removed.");
  }
  const helperImageId = helper.spec.imageId;
  const record = records.find((value) => value.resources.ledger?.specDigest === ledger.specDigest &&
    value.images.some((image) => image.id === helperImageId));
  if (record === undefined) unproven("The destroy snapshot reader image has no matching generation receipt.");
  if (verified.empty === true) {
    if (inventory.sessions.length !== 0 || verified.records !== 0 || helper.spec.operation !== "empty" || intent.empty !== true ||
      record.intent.resources.ledger?.inherited !== null || await readSandboxEvidence(layout, record.root, "broker-start-intent.json") !== undefined) {
      unproven("An empty ledger snapshot does not prove a never-started fresh ledger.");
    }
    const text = `${JSON.stringify({ type: "empty-ledger", version: 1, engineId: ctx.engine.id, ledger })}\n${JSON.stringify({ type: "complete", records: 0 })}\n`;
    if (createHash("sha256").update(text).digest("hex") !== inventory.snapshotDigest) unproven("The empty-ledger snapshot has a disputed identity.");
    await readSnapshotDigest(ctx, inventory.snapshotDigest);
    return;
  }
  if (helper.spec.operation !== "inventory" || !Number.isSafeInteger(verified.records) || Number(verified.records) < 0) unproven("The destroy ledger snapshot has no complete row count.");
  const identity = { version: 1 as const, engineId: ctx.engine.id, ...inventory.identity, egress: record.intent.sandbox.egress };
  const remaining = new Map(inventory.sessions.map((row) => [row.hash, row]));
  const parser = sandboxInventoryParser(identity, {
    async writeHeader(value) {
      if (!isDeepStrictEqual(value, verified.header)) unproven("The destroy snapshot header changed after completion.");
    },
    async writeUniqueSession(row) {
      const index = await readSandboxEvidence(layout, join(ctx.root, "sessions"), `${row.hash}.json`);
      if (!isDeepStrictEqual(index, row)) unproven("A destroy snapshot row has no matching durable unique index.");
      const selected = remaining.get(row.hash);
      if (selected !== undefined) {
        if (!isDeepStrictEqual(selected, row)) unproven("A destroy session differs from its immutable snapshot receipt.");
        remaining.delete(row.hash);
      } else {
        const actual = await inspectSandboxSession(ctx.engine, identity, row);
        if (actual.worker !== null || actual.workspace !== null) unproven("The destroy snapshot contains an object omitted from the sealed removal set.");
      }
    },
    async complete(value) {
      if (value.records !== verified.records || remaining.size !== 0) unproven("The destroy removal set is not covered by its complete snapshot.");
    },
  });
  const path = join(ctx.root, "ledger-snapshot.ndjson");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o077) !== 0) unproven("The destroy snapshot is not a private regular file.");
    const digest = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: 8192 })) {
      const bytes = chunk as Buffer;
      digest.update(bytes);
      await parser.write(bytes);
    }
    const after = await lstat(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
      digest.digest("hex") !== inventory.snapshotDigest) unproven("The immutable destroy snapshot changed during verification.");
    await parser.finish(0);
  } finally { await file.close(); }
  let indices = 0;
  for await (const entry of await opendir(join(ctx.root, "sessions"))) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/u.test(entry.name)) unproven("The destroy snapshot unique index is disputed.");
    indices += 1;
  }
  if (indices !== verified.records) unproven("The complete destroy snapshot count differs from its unique durable indices.");
}

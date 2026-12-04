import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { DOCKER_IMAGE_ID, DOCKER_OBJECT_ID, dockerFailure, unproven } from "./eve-docker-engine.js";
import { readSandboxEvidence, sandboxJournalEntries } from "./eve-docker-sandbox-journal.js";
import { validateSandboxSessionRow } from "./eve-docker-sandbox-exec.js";
import {
  validateSandboxImageReceipt, validateSandboxImageSpec, validateSandboxResourceReceipt, validateSandboxResourceSpec,
  type SandboxEgress, type SandboxImageReceipt, type SandboxResourceReceipt, type SandboxResourceSpec,
} from "./eve-docker-sandbox-resources.js";
import {
  dockerProjectId, dockerResourceNames, dockerTargetKey, ownsPort, type DockerIdentity, type DockerSelector,
} from "./eve-docker-state.js";
import { readEveTargetGeneration, readEveTargetPointerStrict, type EveTargetStateLayout } from "./eve-target-state.js";

export const SANDBOX_ROLES = ["app", "control", "ledger", "broker", "egress", "proxy", "proxy-ipc"] as const;
export type SandboxFixedRole = typeof SANDBOX_ROLES[number];
export const sandboxDigest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const sandboxObject = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const HASH = /^[a-f0-9]{64}$/u;
const NONCE = /^[a-f0-9]{32}$/u;
const GENERATION = /^docker-[a-f0-9]{32}$/u;
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);

export interface SandboxResourcePlan {
  readonly kind: "network" | "volume" | "container";
  readonly name: string;
  readonly birth: string | null;
  readonly inherited: { readonly generationId: string; readonly receipt: SandboxResourceReceipt } | null;
}

export interface SandboxIntent extends DockerIdentity {
  readonly schemaVersion: 2;
  readonly target: "docker";
  readonly status: "intent";
  readonly engineId: string;
  readonly generationId: string;
  readonly releaseId: string;
  readonly reservationNonce: string;
  readonly sourceDigest: string;
  readonly outputDigest: string;
  readonly eveVersion: "1.7.0";
  readonly workflowWorld: "@workflow/world-postgres";
  readonly workflowWorldVersion: "5.5.2";
  readonly databaseFingerprint: string;
  readonly runtimeVariableNames: readonly string[];
  readonly imageId: string;
  readonly host: "127.0.0.1";
  readonly requestedPort: number;
  readonly containerName: string;
  readonly priorGenerationId: string | null;
  readonly priorContainerId: string | null;
  readonly sandbox: { readonly provider: "eden-docker"; readonly protocol: 1; readonly egress: SandboxEgress };
  readonly providerVersion: string;
  readonly preparedProductDigest: string;
  readonly resources: Partial<Readonly<Record<SandboxFixedRole, SandboxResourcePlan>>>;
}

export interface SandboxRecord {
  readonly root: string;
  readonly intent: SandboxIntent;
  readonly resources: Partial<Readonly<Record<SandboxFixedRole, SandboxResourceReceipt>>>;
  readonly specs: Partial<Readonly<Record<SandboxFixedRole, SandboxResourceSpec>>>;
  readonly service: SandboxResourceReceipt | undefined;
  readonly serviceSpec: SandboxResourceSpec | undefined;
  readonly images: readonly SandboxImageReceipt[];
  readonly canaryIntent: Record<string, unknown> | undefined;
  readonly canaryProof: Record<string, unknown> | undefined;
  readonly deployed: boolean;
  readonly destroyed: boolean;
  readonly aborted: boolean;
}

export interface SandboxHistory {
  readonly records: readonly SandboxRecord[];
  readonly current: SandboxRecord | undefined;
  readonly pointer: string | undefined;
}

export function sandboxResourceName(identity: DockerIdentity, role: SandboxFixedRole, release: string): string {
  if (role === "app") return dockerResourceNames(identity, release).networkName;
  const stem = `eden-docker-${role}-${dockerTargetKey(identity.environment, identity.name)}-${identity.instance}`;
  return role === "broker" || role === "proxy" ? `${stem}-${release}` : stem;
}

export function sandboxSwitch(): never {
  throw dockerFailure("EVE_DOCKER_SANDBOX_SWITCH", "The existing target does not have the same sandbox, egress, provider pin and dedicated database.",
    "Use a fresh --name and a dedicated Postgres database; live sandbox or egress changes are not supported.");
}

function checkReceipt(intent: SandboxIntent, role: SandboxFixedRole | "service", value: unknown): SandboxResourceReceipt {
  const receipt = validateSandboxResourceReceipt(value);
  const { spec } = receipt;
  const plan = role === "service" ? undefined : intent.resources[role];
  if (spec.role !== role || spec.engineId !== intent.engineId || !isDeepStrictEqual(spec.identity, {
    projectId: intent.projectId, environment: intent.environment, name: intent.name, instance: intent.instance,
  }) || spec.name !== (role === "service" ? intent.containerName : plan?.name) ||
    (spec.kind !== "container" && spec.birth !== plan?.birth) ||
    (role === "service" && (spec.kind !== "container" || spec.imageId !== intent.imageId || spec.role !== "service" ||
      spec.generationId !== intent.generationId || spec.port !== intent.requestedPort || spec.databaseFingerprint !== intent.databaseFingerprint)) ||
    (spec.kind === "container" && spec.release !== intent.releaseId && plan?.inherited === null)) {
    return unproven("A sandbox resource receipt does not match its immutable target plan.");
  }
  return receipt;
}

function parseIntent(raw: Record<string, unknown>, root: string, selector: DockerSelector, engineId: string): SandboxIntent {
  if (raw.schemaVersion === 1) sandboxSwitch();
  const sandbox = sandboxObject(raw.sandbox);
  if (raw.schemaVersion !== 2 || raw.target !== "docker" || raw.status !== "intent" ||
    raw.projectId !== dockerProjectId(selector.projectRoot) || raw.environment !== selector.environment || raw.name !== selector.name ||
    raw.generationId !== basename(root) || !matches(raw.generationId, GENERATION) ||
    !matches(raw.instance, NONCE) || !matches(raw.releaseId, NONCE) || !matches(raw.reservationNonce, NONCE) ||
    !matches(raw.sourceDigest, HASH) || !matches(raw.outputDigest, HASH) || !matches(raw.databaseFingerprint, HASH) ||
    !matches(raw.preparedProductDigest, HASH) || !matches(raw.imageId, DOCKER_IMAGE_ID) ||
    raw.eveVersion !== "1.7.0" || raw.workflowWorld !== "@workflow/world-postgres" || raw.workflowWorldVersion !== "5.5.2" ||
    raw.host !== "127.0.0.1" || !ownsPort(raw.requestedPort) ||
    !matches(raw.providerVersion, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u) ||
    sandbox.provider !== "eden-docker" || sandbox.protocol !== 1 || !["none", "registries", "public"].includes(String(sandbox.egress)) ||
    !Array.isArray(raw.runtimeVariableNames) || !raw.runtimeVariableNames.every((name) => matches(name, /^[A-Za-z_][A-Za-z0-9_]*$/u)) ||
    (raw.priorGenerationId === null ? raw.priorContainerId !== null :
      (!matches(raw.priorGenerationId, GENERATION) || !matches(raw.priorContainerId, DOCKER_OBJECT_ID)))) {
    return unproven("The sandbox generation intent does not prove its target, protocol or candidate.");
  }
  if (raw.engineId !== engineId) throw dockerFailure("EVE_DOCKER_ENGINE_MISMATCH", "The sandbox target belongs to another Docker engine.");
  const intent = raw as unknown as SandboxIntent;
  const resources = sandboxObject(raw.resources);
  const expected = SANDBOX_ROLES.filter((role) => intent.sandbox.egress !== "none" || !["egress", "proxy", "proxy-ipc"].includes(role));
  if (!isDeepStrictEqual(Object.keys(resources).sort(), [...expected].sort()) ||
    Object.hasOwn(raw, "volumeName") || Object.hasOwn(raw, "volumeBirth") || Object.hasOwn(raw, "mount") ||
    intent.containerName !== dockerResourceNames(intent, intent.releaseId).containerName) {
    return unproven("The sandbox resource plan mixes modes or has an unexpected role.");
  }
  for (const role of expected) {
    const plan = sandboxObject(resources[role]);
    const kind = ["app", "control", "egress"].includes(role) ? "network" : ["ledger", "proxy-ipc"].includes(role) ? "volume" : "container";
    if (plan.kind !== kind || plan.name !== sandboxResourceName(intent, role, intent.releaseId) ||
      (["app", "broker", "proxy"].includes(role) ? plan.birth !== null : !matches(plan.birth, NONCE))) {
      return unproven("The sandbox resource plan has an unexpected name, kind or birth.");
    }
    if (plan.inherited !== null) {
      const inherited = sandboxObject(plan.inherited);
      if (inherited.generationId !== intent.priorGenerationId || !["app", "control", "ledger", "egress"].includes(role)) {
        return unproven("The sandbox resource inheritance is not from its exact predecessor.");
      }
      checkReceipt(intent, role, inherited.receipt);
    }
  }
  return intent;
}

async function recordedStep(layout: EveTargetStateLayout, root: string, name: string, engineId: string, subject: unknown): Promise<Record<string, unknown> | undefined> {
  const intent = await readSandboxEvidence(layout, root, `${name}-intent.json`);
  const receipt = await readSandboxEvidence(layout, root, `${name}-verified.json`);
  if (intent !== undefined && (intent.version !== 1 || intent.status !== "intent" || intent.engineId !== engineId ||
    subject === undefined || !isDeepStrictEqual(intent.subject, subject))) unproven("A sandbox operation intent has a disputed subject.");
  if (receipt !== undefined && (intent === undefined || receipt.version !== 1 || receipt.status !== "verified" ||
    receipt.engineId !== engineId || receipt.intentDigest !== sandboxDigest(intent))) unproven("A sandbox operation proof has no exact immutable intent.");
  return receipt === undefined ? undefined : sandboxObject(receipt.value);
}

async function recordedAdmin(layout: EveTargetStateLayout, root: string, key: string, operation: string, broker: SandboxResourceReceipt | undefined): Promise<Record<string, unknown> | undefined> {
  const intent = await readSandboxEvidence(layout, root, `${key}-intent.json`);
  const receipt = await readSandboxEvidence(layout, root, `${key}-verified.json`);
  if (intent !== undefined && (broker === undefined || intent.status !== "intent" || intent.brokerId !== broker.id ||
    intent.operation !== operation || !Number.isSafeInteger(intent.epoch) || Number(intent.epoch) < 1)) unproven("A sandbox admin intent has a disputed broker or epoch.");
  if (receipt !== undefined && (intent === undefined || receipt.status !== "verified" || receipt.brokerId !== broker?.id ||
    receipt.beforeEpoch !== intent.epoch || receipt.epoch !== Number(intent.epoch) + 1 || typeof receipt.reconciled !== "boolean" ||
    !Number.isSafeInteger(receipt.active) || Number(receipt.active) < 0 ||
    (operation === "admit" ? receipt.admission !== "open" || !receipt.reconciled :
      operation === "canaries" ? receipt.admission !== "canaries" || !receipt.reconciled : receipt.admission !== "fenced") ||
    (["reconcile", "drain"].includes(operation) && receipt.active !== 0) || (operation === "reconcile" && !receipt.reconciled))) {
    unproven("A sandbox admin proof has no matching epoch transition.");
  }
  return receipt;
}

export async function readSandboxHistory(layout: EveTargetStateLayout, selector: DockerSelector, engineId: string): Promise<SandboxHistory> {
  const roots = await sandboxJournalEntries(layout, "generations");
  const pointer = await readEveTargetPointerStrict(layout.targetRoot);
  const currentRoot = pointer === undefined ? undefined : await readEveTargetGeneration(layout.targetRoot);
  if (pointer !== undefined && (currentRoot === undefined || !roots.includes(currentRoot))) {
    unproven("Sandbox CURRENT is not a contained deployment generation.");
  }
  const records: SandboxRecord[] = [];
  for (const root of roots) {
    const raw = await readSandboxEvidence(layout, root, "intent.json");
    if (raw === undefined) {
      if (root === currentRoot) unproven("Sandbox CURRENT has no intent.");
      continue;
    }
    const intent = parseIntent(raw, root, selector, engineId);
    const resources: Partial<Record<SandboxFixedRole, SandboxResourceReceipt>> = {};
    const specs: Partial<Record<SandboxFixedRole, SandboxResourceSpec>> = {};
    for (const role of SANDBOX_ROLES) {
      const plan = intent.resources[role];
      const planned = await readSandboxEvidence(layout, root, `${role}-intent.json`);
      const created = await readSandboxEvidence(layout, root, `${role}-created.json`);
      if (plan === undefined) {
        if (planned !== undefined || created !== undefined) unproven("An omitted sandbox role has creation evidence.");
        continue;
      }
      if (plan.inherited !== null) {
        if (planned !== undefined || created !== undefined) unproven("An inherited sandbox object also has a new creation attempt.");
        resources[role] = checkReceipt(intent, role, plan.inherited.receipt);
        specs[role] = resources[role].spec;
        continue;
      }
      if (planned !== undefined) {
        if (planned.status !== "intent" || planned.generationId !== intent.generationId) unproven("A sandbox role creation intent has disputed lineage.");
        const spec = validateSandboxResourceSpec(planned.spec);
        if (spec.name !== plan.name || spec.role !== role || spec.kind !== plan.kind || spec.engineId !== engineId ||
          !isDeepStrictEqual(spec.identity, { projectId: intent.projectId, environment: intent.environment, name: intent.name, instance: intent.instance }) ||
          (spec.kind !== "container" && spec.birth !== plan.birth)) unproven("A sandbox creation spec differs from its plan.");
        specs[role] = spec;
      }
      if (created !== undefined) {
        if (planned === undefined || created.status !== "created" || created.generationId !== intent.generationId) {
          unproven("A sandbox role receipt has no matching creation intent.");
        }
        const receipt = checkReceipt(intent, role, created.receipt);
        if (!isDeepStrictEqual(receipt.spec, specs[role])) unproven("A sandbox creation receipt has a different configuration.");
        resources[role] = receipt;
      }
    }
    const serviceIntent = await readSandboxEvidence(layout, root, "service-intent.json");
    const container = await readSandboxEvidence(layout, root, "container.json");
    const serviceSpec = serviceIntent === undefined ? undefined : validateSandboxResourceSpec(serviceIntent.spec);
    const service = container === undefined ? undefined : checkReceipt(intent, "service", container.receipt);
    if ((serviceIntent !== undefined && (serviceIntent.status !== "intent" || serviceIntent.generationId !== intent.generationId)) ||
      (service !== undefined && (serviceSpec === undefined || container?.status !== "created" ||
        container.generationId !== intent.generationId || container.id !== service.id || container.name !== intent.containerName ||
        !isDeepStrictEqual(service.spec, serviceSpec)))) unproven("The sandbox Eve receipt has no exact creation intent.");
    const imageEvidence = await readSandboxEvidence(layout, root, "images.json");
    const images: SandboxImageReceipt[] = [];
    const imageRoles = intent.sandbox.egress === "none" ? ["worker-image", "broker-image"] : ["worker-image", "broker-image", "proxy-image"];
    for (const role of ["worker-image", "broker-image", "proxy-image"]) {
      const planned = await readSandboxEvidence(layout, root, `${role}-intent.json`);
      const verified = await readSandboxEvidence(layout, root, `${role}-verified.json`);
      if ((planned !== undefined || verified !== undefined) && !imageRoles.includes(role)) unproven("An omitted sandbox image has build evidence.");
      const spec = planned === undefined ? undefined : validateSandboxImageSpec(planned.spec);
      if (planned !== undefined && (planned.status !== "intent" || spec?.role !== role)) unproven("A sandbox image build intent has a disputed role.");
      if (verified !== undefined) {
        const receipt = validateSandboxImageReceipt(verified.receipt);
        if (verified.status !== "verified" || spec === undefined || !isDeepStrictEqual(receipt.spec, spec)) unproven("A sandbox image receipt has no exact build intent.");
        images.push(receipt);
      }
    }
    if (imageEvidence !== undefined && (!Array.isArray(imageEvidence.images) || !isDeepStrictEqual(imageEvidence.images, images) || images.length !== imageRoles.length)) {
      unproven("The sandbox image bundle does not match its exact per-role build proofs.");
    }
    if (images.some(({ spec }) => spec.engineId !== engineId || spec.release !== intent.releaseId || !isDeepStrictEqual(spec.identity, {
      projectId: intent.projectId, environment: intent.environment, name: intent.name, instance: intent.instance,
    }))) unproven("Sandbox helper images do not belong to their recorded release.");
    const canaryIntent = await readSandboxEvidence(layout, root, "canary-intent.json");
    const canaryProof = await readSandboxEvidence(layout, root, "canary-proof.json");
    const binding = await readSandboxEvidence(layout, root, "binding.json");
    const deployed = await readSandboxEvidence(layout, root, "deployed.json");
    const destroyed = await readSandboxEvidence(layout, root, "destroyed.json");
    const aborted = await readSandboxEvidence(layout, root, "aborted.json");
    for (const receipt of [service, resources.broker, resources.proxy]) {
      if (receipt === undefined || receipt.spec.kind !== "container") continue;
      const spec = receipt.spec;
      const expectedImage = spec.role === "service" ? intent.imageId : images.find((image) => image.spec.role === `${spec.role}-image`)?.id;
      if (spec.imageId !== expectedImage) unproven("A sandbox container does not use its exact recorded image.");
      for (const network of spec.networks) {
        const exact = resources[network.role];
        if (exact === undefined || network.id !== exact.id || network.name !== exact.spec.name) unproven("A sandbox attachment has no exact network receipt.");
      }
      for (const mount of spec.mounts) {
        const exact = resources[mount.role as SandboxFixedRole];
        if (exact?.spec.kind !== "volume" || mount.name !== exact.spec.name || mount.birth !== exact.spec.birth) unproven("A sandbox mount has no exact volume birth receipt.");
      }
      if (spec.role === "broker" && (spec.brokerConfig.workerImageId !== images.find((image) => image.spec.role === "worker-image")?.id ||
        spec.brokerConfig.egress !== intent.sandbox.egress || spec.brokerConfig.proxyIpc?.birth !== intent.resources["proxy-ipc"]?.birth)) {
        unproven("The sandbox broker configuration differs from the recorded worker image or IPC birth.");
      }
    }
    const starts = new Map<string, Record<string, unknown> | undefined>();
    for (const [key, receipt] of [["service", service], ["broker", resources.broker], ["proxy", resources.proxy]] as const) {
      const proof = await recordedStep(layout, root, `${key}-start`, engineId, receipt);
      if (proof !== undefined) {
        const value = validateSandboxResourceReceipt(proof);
        if (value.id !== receipt?.id || value.specDigest !== receipt.specDigest || !value.state?.running || value.state.restart !== "no") unproven("A sandbox start proof has a disputed container state.");
      }
      starts.set(key, proof);
    }
    const attached = await recordedStep(layout, root, "service-control-attach", engineId,
      service === undefined || resources.control === undefined ? undefined : { service, control: resources.control });
    if (attached !== undefined) {
      const value = validateSandboxResourceReceipt(attached);
      if (value.id !== service?.id || value.specDigest !== service.specDigest || !value.state?.networkIds.includes(resources.control!.id) || value.state.running) unproven("The Eve control attachment proof is disputed.");
    }
    if (starts.get("service") !== undefined && attached === undefined) unproven("Eve started without a verified control attachment.");
    const reconciled = await recordedAdmin(layout, root, "broker-reconcile", "reconcile", resources.broker);
    const allowed = await recordedAdmin(layout, root, "canary-allow", "canaries", resources.broker);
    const fenced = await recordedAdmin(layout, root, "canary-fence", "fence", resources.broker);
    const admitted = await recordedAdmin(layout, root, "broker-admit", "admit", resources.broker);
    if (reconciled !== undefined && starts.get("broker") === undefined || allowed !== undefined &&
      (reconciled === undefined || allowed.beforeEpoch !== reconciled.epoch)) unproven("The sandbox canary admission has no exact reconciled broker epoch.");
    const migrationIntent = await readSandboxEvidence(layout, root, "migration-intent.json");
    const migrated = await readSandboxEvidence(layout, root, "migration-verified.json");
    const quiesced = await readSandboxEvidence(layout, root, "quiesce-verified.json");
    if (quiesced !== undefined && (quiesced.status !== "verified" || quiesced.generationId !== intent.priorGenerationId ||
      !matches(quiesced.snapshotDigest, HASH) || !Number.isInteger(quiesced.retained) || Number(quiesced.retained) < 0 || Number(quiesced.retained) > 64 ||
      quiesced.writersStopped !== true || quiesced.brokerRemoved !== true)) unproven("The predecessor quiescence proof is incomplete.");
    if (migrationIntent !== undefined && (migrationIntent.status !== "intent" || migrationIntent.imageId !== intent.imageId ||
      migrationIntent.predecessorQuiesced !== (intent.priorGenerationId !== null) || reconciled === undefined ||
      (intent.priorGenerationId !== null && quiesced === undefined))) unproven("Migration has no exact reconciled and quiesced predecessor boundary.");
    if (migrated !== undefined && (migrationIntent === undefined || migrated.status !== "verified" || migrated.imageId !== intent.imageId)) unproven("The migration proof has no exact intent.");
    if (serviceIntent !== undefined && migrated === undefined) unproven("Eve creation has no verified migration boundary.");
    if (canaryIntent !== undefined && (canaryIntent.status !== "intent" || canaryIntent.generationId !== intent.generationId ||
      canaryIntent.outputDigest !== intent.outputDigest || canaryIntent.preparedProductDigest !== intent.preparedProductDigest ||
      !Array.isArray(canaryIntent.hashes) || canaryIntent.hashes.length !== 2 || new Set(canaryIntent.hashes).size !== 2 ||
      !canaryIntent.hashes.every((hash) => matches(hash, HASH)) || migrated === undefined || starts.get("service") === undefined ||
      (resources.proxy !== undefined && starts.get("proxy") === undefined))) unproven("The sandbox canary intent is not bound to two candidate identities and a started topology.");
    if (canaryProof !== undefined && (canaryIntent === undefined || canaryProof.status !== "verified" ||
      canaryProof.generationId !== intent.generationId || !isDeepStrictEqual(canaryProof.hashes, canaryIntent.hashes) ||
      canaryProof.outputDigest !== intent.outputDigest || canaryProof.preparedProductDigest !== intent.preparedProductDigest ||
      !Number.isSafeInteger(canaryProof.epoch) || Number(canaryProof.epoch) < 1 ||
      canaryProof.admission !== "fenced" || canaryProof.reconciled !== true || canaryProof.active !== 0 ||
      canaryProof.isolation !== true || canaryProof.cleanup !== true || allowed === undefined || fenced === undefined ||
      fenced.beforeEpoch !== allowed.epoch || canaryProof.epoch !== fenced.epoch || !Array.isArray(canaryProof.canaries) ||
      canaryProof.canaries.length !== 2 || !isDeepStrictEqual(canaryProof.canaries.map((row) => {
        const value = validateSandboxSessionRow(row, intent.sandbox.egress);
        if (value.phase !== "ended" || value.volume !== "removed" || value.worker?.stage !== "removed") unproven("A canary promotion row has no ended absence state.");
        return value.hash;
      }), canaryIntent.hashes))) unproven("The sandbox canary proof is incomplete or belongs to another candidate.");
    if (admitted !== undefined && (canaryProof === undefined || deployed === undefined || admitted.beforeEpoch !== canaryProof.epoch)) unproven("The sandbox was admitted without a deployed candidate and its exact fenced canary epoch.");
    if (binding !== undefined && (service === undefined || binding.containerId !== service.id || binding.port !== intent.requestedPort)) {
      unproven("The sandbox serving binding does not match its exact Eve receipt.");
    }
    if (deployed !== undefined && (deployed.status !== "deployed" || deployed.containerId !== service?.id || binding === undefined ||
      deployed.port !== intent.requestedPort || deployed.origin !== `http://127.0.0.1:${intent.requestedPort}` ||
      canaryProof === undefined || Object.keys(resources).length !== Object.keys(intent.resources).length || imageEvidence === undefined)) {
      unproven("A sandbox deployment lacks its complete topology, binding or canary proof.");
    }
    if (destroyed !== undefined && (destroyed.status !== "destroyed" || destroyed.instance !== intent.instance ||
      !matches(destroyed.mutation, NONCE) || !matches(destroyed.inventoryDigest, HASH))) unproven("A sandbox destruction receipt is malformed.");
    if (destroyed !== undefined) {
      const destroyRoot = join(layout.targetRoot, "destroys", String(destroyed.mutation));
      const inventory = await readSandboxEvidence(layout, destroyRoot, "inventory.json");
      if (inventory === undefined || sandboxDigest(inventory) !== destroyed.inventoryDigest || inventory.mutation !== destroyed.mutation ||
        inventory.engineId !== engineId || !Array.isArray(inventory.generations) || !inventory.generations.includes(intent.generationId) ||
        !Array.isArray(inventory.fixed) || !Array.isArray(inventory.sessions)) unproven("A destroyed generation has no matching contained removal inventory.");
      for (const rawReceipt of inventory.fixed) {
        const receipt = validateSandboxResourceReceipt(rawReceipt);
        const proof = await recordedStep(layout, destroyRoot, `object-${receipt.specDigest}-remove`, engineId, receipt);
        if (proof?.absent !== true || proof.id !== receipt.id || proof.specDigest !== receipt.specDigest) unproven("A destroyed generation lacks its fixed-resource absence trail.");
      }
      for (const row of inventory.sessions) {
        const value = validateSandboxSessionRow(row, intent.sandbox.egress);
        for (const part of ["worker", "workspace"]) {
          const proof = await recordedStep(layout, destroyRoot, `session-${value.hash}-${part}-remove`, engineId, value);
          if (proof?.absent !== true) unproven("A destroyed generation lacks its session-resource absence trail.");
        }
      }
    }
    if (aborted !== undefined && (aborted.status !== "reservation-refused" || service !== undefined || images.length !== 0 ||
      Object.entries(resources).some(([role]) => intent.resources[role as SandboxFixedRole]?.inherited === null) ||
      deployed !== undefined || root === currentRoot)) unproven("A sandbox aborted transaction has conflicting mutations.");
    records.push({ root, intent, resources, specs, service, serviceSpec, images, canaryIntent, canaryProof,
      deployed: deployed !== undefined, destroyed: destroyed !== undefined, aborted: aborted !== undefined });
  }
  const current = records.find(({ root }) => root === currentRoot);
  if (pointer !== undefined && (current === undefined || !current.deployed || current.aborted)) unproven("Sandbox CURRENT has no verified deployed generation.");
  for (const record of records) {
    const { intent } = record;
    if (intent.priorGenerationId === null) continue;
    const prior = records.find((entry) => entry.intent.generationId === intent.priorGenerationId);
    if (prior === undefined || !prior.deployed || prior.aborted || prior.service?.id !== intent.priorContainerId || prior.intent.instance !== intent.instance ||
      prior.intent.requestedPort !== intent.requestedPort || !isDeepStrictEqual(prior.intent.sandbox, intent.sandbox) ||
      prior.intent.providerVersion !== intent.providerVersion || prior.intent.databaseFingerprint !== intent.databaseFingerprint) {
      unproven("The sandbox update has no exact compatible predecessor.");
    }
    const chain = new Set<string>([intent.generationId]);
    let ancestor: SandboxRecord | undefined = prior;
    while (ancestor !== undefined) {
      if (chain.has(ancestor.intent.generationId)) unproven("The sandbox predecessor lineage is cyclic.");
      chain.add(ancestor.intent.generationId);
      const parent: string | null = ancestor.intent.priorGenerationId;
      ancestor = records.find((entry) => entry.intent.generationId === parent);
    }
    for (const role of ["app", "control", "ledger", "egress"] as const) {
      const plan = intent.resources[role];
      if (plan === undefined && role === "egress") continue;
      if (plan?.inherited?.generationId !== prior.intent.generationId || !isDeepStrictEqual(plan.inherited.receipt, prior.resources[role])) {
        unproven("The sandbox inherited resources differ from the predecessor's exact receipts.");
      }
    }
    if (intent.resources["proxy-ipc"]?.birth === prior.intent.resources["proxy-ipc"]?.birth && intent.sandbox.egress !== "none") {
      unproven("A sandbox update reused its predecessor's IPC birth.");
    }
    const boundary = await readSandboxEvidence(layout, record.root, "quiesce-intent.json");
    const quiesced = await readSandboxEvidence(layout, record.root, "quiesce-verified.json");
    if (boundary !== undefined && !isDeepStrictEqual(boundary, { status: "intent", generationId: prior.intent.generationId,
      service: prior.service, broker: prior.resources.broker, ledger: prior.resources.ledger })) unproven("The predecessor quiescence intent has disputed receipt references.");
    const fenced = await recordedAdmin(layout, record.root, "predecessor-fence", "fence", prior.resources.broker);
    const drained = await recordedAdmin(layout, record.root, "predecessor-drain", "drain", prior.resources.broker);
    if (drained !== undefined && (fenced === undefined || drained.beforeEpoch !== fenced.epoch)) unproven("The predecessor drain has no matching fenced epoch.");
    for (const [key, receipt] of [["predecessor-service", prior.service], ["predecessor-broker", prior.resources.broker], ["predecessor-proxy", prior.resources.proxy]] as const) {
      const restartOff = await recordedStep(layout, record.root, `${key}-restart-off`, engineId, receipt);
      const stopped = await recordedStep(layout, record.root, `${key}-stop`, engineId, receipt);
      if (stopped !== undefined && restartOff === undefined) unproven("A predecessor stop has no restart-disabled proof.");
      if (restartOff !== undefined && restartOff.absent !== true) {
        const value = validateSandboxResourceReceipt(restartOff);
        if (value.id !== receipt?.id || value.specDigest !== receipt.specDigest || value.state?.restart !== "no") unproven("A predecessor restart policy proof is disputed.");
      }
      if (stopped !== undefined && stopped.absent !== true) {
        const value = validateSandboxResourceReceipt(stopped);
        if (value.id !== receipt?.id || value.specDigest !== receipt.specDigest || value.state?.running !== false || value.state.restart !== "no") unproven("A predecessor stop proof is disputed.");
      }
      if (quiesced !== undefined && receipt !== undefined && stopped === undefined) unproven("The predecessor quiescence proof lacks a stopped writer.");
      if (key !== "predecessor-service") {
        const removed = await recordedStep(layout, record.root, `${key}-remove`, engineId, receipt);
        if (removed !== undefined && (receipt === undefined || stopped === undefined || removed.absent !== true || removed.id !== receipt.id || removed.specDigest !== receipt.specDigest)) unproven("A predecessor removal has no exact stopped-container absence proof.");
        if (quiesced !== undefined && receipt !== undefined && removed === undefined) unproven("The predecessor quiescence proof lacks writer removal.");
      }
    }
    const oldIpc = prior.resources["proxy-ipc"];
    const retired = await recordedStep(layout, record.root, "old-ipc-remove", engineId, oldIpc);
    if (retired !== undefined && (oldIpc === undefined || retired.absent !== true || retired.id !== oldIpc.id || retired.specDigest !== oldIpc.specDigest)) unproven("The old IPC retirement does not prove the exact previous birth absent.");
    if (record.resources["proxy-ipc"] !== undefined && retired === undefined) unproven("The new IPC birth has no exact old-birth retirement proof.");
    if (quiesced !== undefined) {
      const snapshot = await readSandboxEvidence(layout, record.root, "ledger-snapshot-verified.json");
      if (boundary === undefined || snapshot?.status !== "verified" || snapshot.digest !== quiesced.snapshotDigest ||
        (oldIpc !== undefined && retired === undefined)) unproven("The predecessor quiescence proof lacks its complete durable snapshot and IPC retirement.");
    }
    if ((record.resources.broker !== undefined || record.resources.proxy !== undefined || record.resources["proxy-ipc"] !== undefined) && quiesced === undefined) {
      unproven("A replacement sandbox writer or IPC birth exists without predecessor quiescence.");
    }
  }
  if (new Set(records.filter((r) => !r.destroyed && !r.aborted).map((r) => r.intent.instance)).size > 1) {
    unproven("Multiple sandbox instances have unresolved evidence for this target.");
  }
  return { records, current, pointer };
}

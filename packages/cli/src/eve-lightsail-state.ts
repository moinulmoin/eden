import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";

import { awsFailure, type AwsSelector } from "./eve-aws-contract.js";
import { LS_NONCE, LS_RESOURCE_NAME, strictIpv4, type EveLightsailConfig, type EveLightsailNames } from "./eve-lightsail-contract.js";
import { acquireEveTargetLock, eveTargetFoldersLocal, releaseEveTargetLock, type EveTargetLock, type EveTargetStateLayout } from "./eve-target-state.js";
import { EveCliError } from "./eve.js";

// The one durable record of a Lightsail server target: a single JSON document per environment and name, written
// atomically. Everything else is read live from AWS at command time. The file pins what live reads cannot prove on
// their own: the nonce the resource names embed, the resource ARNs (a static IP has no tags, so its ARN is its only
// verified identity) and the attachment between them. No pending markers: a create or allocate whose reply was lost
// is settled by reading the uniquely named resource back and checking its scope, birth tag and attachment, and a
// name that stays absent through the bounded poll means the write never landed, since duplicate names are the
// service's own proof it did.

export interface EveLightsailTargetState {
  readonly schemaVersion: 1;
  readonly account: string;
  readonly region: string;
  readonly nonce: string;
  /** The recorded unique names, written before the first write. */
  readonly instanceName: string;
  readonly staticIpName: string;
  /** Canonical UTC time the first create write was sent, recorded before it. A candidate created before this
   * instant is never the one this command created. */
  readonly createStartedAt: string;
  /** Null until the resource's ARN has been verified in scope and pinned. */
  readonly instanceArn: string | null;
  readonly staticIpArn: string | null;
  /** The static IP address once it is attached to the recorded instance. */
  readonly publicIp: string | null;
  /** Set once the destroy is proved, whether this command sent the deletes or an earlier one did. */
  readonly destroyed?: true;
}

interface EveLightsailLayout extends EveTargetStateLayout {
  readonly selector: AwsSelector;
}

function invalid(message: string): never {
  throw awsFailure("EVE_LS_STATE_INVALID", message);
}

export function lightsailLayout(selector: AwsSelector): EveLightsailLayout {
  if (!isAbsolute(selector.projectRoot)) invalid("The Lightsail state needs a canonical project root.");
  const artifactRoot = join(selector.projectRoot, ".eden");
  const deploymentRoot = join(artifactRoot, "eve-deploy", "providers", "lightsail");
  const pointerKey = `${selector.environment}-${selector.name}`;
  const targetRoot = join(deploymentRoot, "targets", pointerKey);
  return {
    selector, artifactRoot, deploymentRoot, targetRoot, pointerKey,
    lockRoot: join(deploymentRoot, "locks"),
    generationsRoot: join(targetRoot, "generations"),
  };
}

async function fileInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return invalid("A Lightsail target state path could not be inspected.");
  }
}

async function verifyDirectory(path: string, required: boolean): Promise<void> {
  const info = await fileInfo(path);
  if (info === undefined && !required) return;
  if (info?.isDirectory() !== true || await realpath(path).catch(() => undefined) !== path) {
    invalid("The Lightsail target state directory is not a contained directory.");
  }
}

export async function verifyLightsailLayout(layout: EveLightsailLayout): Promise<void> {
  await verifyDirectory(layout.selector.projectRoot, true);
  const { artifactRoot, deploymentRoot, lockRoot, targetRoot } = layout;
  for (const path of [
    artifactRoot, dirname(dirname(deploymentRoot)), dirname(deploymentRoot), deploymentRoot,
    lockRoot, dirname(targetRoot), targetRoot,
  ]) await verifyDirectory(path, false);
  if (!await eveTargetFoldersLocal(layout)) invalid("The Lightsail target state escaped its project boundary.");
}

export async function acquireLightsailTargetLock(
  layout: EveLightsailLayout, operation: "deploy" | "destroy" | "connect", operationNonce: string,
): Promise<EveTargetLock> {
  await verifyLightsailLayout(layout);
  try {
    return await acquireEveTargetLock(layout, layout.pointerKey,
      () => `${JSON.stringify({ schemaVersion: 1, target: "lightsail", operation, operationNonce, pid: process.pid })}\n`,
      () => new EveCliError({
        code: "EVE_DEPLOY_BUSY", message: "This project already has a Lightsail operation lock.", source: "aws",
        remediation: "Another command for this server is running or stopped without releasing its lock. " +
          "Wait for it, or remove the stale lock file only when no such command can still be running, then retry.",
      }));
  } catch (error: unknown) {
    if (error instanceof EveCliError) throw error;
    return invalid("The Lightsail target lock could not be written exclusively.");
  }
}

export async function releaseLightsailTargetLock(layout: EveLightsailLayout, lock: EveTargetLock): Promise<boolean> {
  await verifyLightsailLayout(layout);
  if (lock.path !== join(layout.lockRoot, `${layout.pointerKey}.lock`) ||
      (await fileInfo(lock.path))?.isFile() !== true) return false;
  return releaseEveTargetLock(lock).catch(() => false);
}

function statePath(layout: EveLightsailLayout): string {
  return join(layout.targetRoot, "target.json");
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function validStateShape(value: unknown): value is EveLightsailTargetState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as EveLightsailTargetState;
  return exactKeys(state, ["schemaVersion", "account", "region", "nonce", "instanceName", "staticIpName",
    "instanceArn", "staticIpArn", "publicIp", "destroyed", "createStartedAt"]) &&
    state.schemaVersion === 1 &&
    /^\d{12}$/u.test(state.account) && typeof state.region === "string" && state.region.length > 0 &&
    LS_NONCE.test(state.nonce) &&
    typeof state.createStartedAt === "string" && Number.isFinite(Date.parse(state.createStartedAt)) &&
    LS_RESOURCE_NAME.test(state.instanceName) && state.instanceName === `eden-ls-${state.nonce}-i` &&
    LS_RESOURCE_NAME.test(state.staticIpName) && state.staticIpName === `eden-ls-${state.nonce}-ip` &&
    nullableString(state.instanceArn) && nullableString(state.staticIpArn) &&
    (state.publicIp === null || (typeof state.publicIp === "string" && strictIpv4(state.publicIp))) &&
    (state.destroyed === undefined || state.destroyed === true);
}

export function parseLightsailTargetState(value: unknown, config: EveLightsailConfig): EveLightsailTargetState {
  if (!validStateShape(value)) invalid("The Lightsail target state is not one Eden wrote for this target.");
  if (value.account !== config.account || value.region !== config.region) {
    throw awsFailure("EVE_LS_SCOPE_MISMATCH", "The Lightsail target state belongs to a different AWS account or region.");
  }
  return value;
}

export async function readLightsailTargetState(
  layout: EveLightsailLayout, config: EveLightsailConfig,
): Promise<EveLightsailTargetState | undefined> {
  await verifyLightsailLayout(layout);
  const path = statePath(layout);
  const info = await fileInfo(path);
  if (info === undefined) return undefined;
  if (!info.isFile()) invalid("The Lightsail target state is not a regular file.");
  const text = await readFile(path, "utf8").catch(() => invalid("The Lightsail target state could not be read."));
  try {
    return parseLightsailTargetState(JSON.parse(text), config);
  } catch (error: unknown) {
    if (error instanceof EveCliError) throw error;
    invalid("The Lightsail target state does not parse as JSON.");
  }
}

// The atomic write: the whole document to a temporary sibling, fsync, rename over the target, fsync the directory.
export async function writeLightsailTargetState(
  layout: EveLightsailLayout, config: EveLightsailConfig, state: EveLightsailTargetState,
): Promise<void> {
  parseLightsailTargetState(JSON.parse(JSON.stringify(state)), config);
  await mkdir(layout.targetRoot, { recursive: true });
  await verifyLightsailLayout(layout);
  const path = statePath(layout);
  const staged = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    .catch(() => invalid("The Lightsail target state could not be staged for writing."));
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close().catch(() => undefined);
  }
  try {
    await rename(staged, path);
  } catch {
    await rm(staged, { force: true }).catch(() => undefined);
    invalid("The Lightsail target state could not be written atomically.");
  }
  const directory = await open(dirname(path), constants.O_RDONLY).catch(() => undefined);
  if (directory !== undefined) {
    await directory.sync().catch(() => undefined);
    await directory.close().catch(() => undefined);
  }
}

// The initial state, written before the first write: unique names pinned, nothing else yet. The caller passes the
// create-start time from its own clock so the adoption proof compares one consistent time source end to end.
export function initialLightsailState(
  config: EveLightsailConfig, nonce: string, names: EveLightsailNames, createStartedAt: string,
): EveLightsailTargetState {
  return {
    schemaVersion: 1, account: config.account, region: config.region, nonce,
    instanceName: names.instance, staticIpName: names.staticIp,
    instanceArn: null, staticIpArn: null, publicIp: null,
    createStartedAt,
  };
}

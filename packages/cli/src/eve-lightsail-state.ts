import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { awsFailure, type AwsSelector } from "./eve-aws-contract.js";
import { LS_BIRTH_VALUE, strictIpv4, type EveLightsailConfig } from "./eve-lightsail-contract.js";
import { acquireEveTargetLock, eveTargetFoldersLocal, releaseEveTargetLock, type EveTargetLock, type EveTargetStateLayout } from "./eve-target-state.js";
import { EveCliError } from "./eve.js";

// The one durable record of a Lightsail server target: a single JSON document per environment and name, written
// atomically. The resource names are fixed per target, so the record never carries them; it pins what live reads
// cannot prove on their own: the random birth value the server's birth tag must carry, the resource ARNs (a static
// IP has no tags, so its ARN is its only verified identity) and the attachment between them. A write whose reply was
// lost is settled by reading the fixed-named resource back; a name absent through the bounded poll never landed.

export interface EveLightsailTargetState {
  readonly schemaVersion: 1;
  readonly account: string;
  readonly region: string;
  /** The random birth value, recorded before the first write. The server is ours only while its birth tag carries
   * exactly this value; the static IP is ours only when Amazon says it was created not before the server. */
  readonly birth: string;
  /** Null until the resource's ARN has been verified in scope and pinned. */
  readonly instanceArn: string | null;
  readonly staticIpArn: string | null;
  /** The static IP address once it is attached to the recorded instance. */
  readonly publicIp: string | null;
  /** The public HTTPS name the target serves, remembered so an update without --domain keeps it. */
  readonly domain?: string;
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
  const busy = () => new EveCliError({
    code: "EVE_DEPLOY_BUSY", message: "This project already has a Lightsail operation lock.", source: "aws",
    remediation: "Another command for this server is running on this machine or another one. A lock whose process " +
      "is gone from this machine is reclaimed on its own. Otherwise wait for the command to finish, or remove " +
      `.eden/eve-deploy/providers/lightsail/locks/${layout.pointerKey}.lock only when no such command can still be running anywhere, then retry.`,
  });
  const write = () => acquireEveTargetLock(layout, layout.pointerKey,
    () => `${JSON.stringify({ schemaVersion: 1, target: "lightsail", operation, operationNonce, pid: process.pid, host: hostname() })}\n`,
    busy);
  try {
    try {
      return await write();
    } catch (error: unknown) {
      // A lock the dead holder can never release must not strand a paid server: when the recorded process is
      // gone from this machine, the stale file is reclaimed — byte-identically, so a holder replaced by a live
      // one in between is never removed — and the exclusive write retried once. Anything else stays busy.
      if (!(error instanceof EveCliError) || error.code !== "EVE_DEPLOY_BUSY") throw error;
      await reclaimDeadProcessLock(join(layout.lockRoot, `${layout.pointerKey}.lock`));
      return await write();
    }
  } catch (error: unknown) {
    if (error instanceof EveCliError) throw error;
    return invalid("The Lightsail target lock could not be written exclusively.");
  }
}

// The lock carries its holder's pid and machine: gone means the process ended without its finally, since a
// live process holding the lock is busy by definition. A pid means nothing across machines or pid namespaces,
// so a lock written under another hostname is never reclaimed — a project folder shared between machines keeps
// the always-busy behavior it had. pid 0 probing: success or EPERM is alive, ESRCH is gone.
function lockProcessGone(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as { pid?: unknown; host?: unknown };
    if (parsed.host !== hostname()) return false;
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return false;
    try {
      process.kill(parsed.pid, 0);
      return false;
    } catch (error: unknown) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    return false;
  }
}

async function reclaimDeadProcessLock(lockPath: string): Promise<void> {
  const content = await readFile(lockPath, "utf8").catch(() => undefined);
  if (content === undefined || !lockProcessGone(content)) return;
  // Only the exact bytes that proved dead are removed: a fresh lock written since the read must survive.
  const before = await readFile(lockPath, "utf8").catch(() => undefined);
  if (before === content) await rm(lockPath, { force: true });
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
  return exactKeys(state, ["schemaVersion", "account", "region", "birth",
    "instanceArn", "staticIpArn", "publicIp", "domain", "destroyed"]) &&
    state.schemaVersion === 1 &&
    /^\d{12}$/u.test(state.account) && typeof state.region === "string" && state.region.length > 0 &&
    LS_BIRTH_VALUE.test(state.birth) &&
    nullableString(state.instanceArn) && nullableString(state.staticIpArn) &&
    (state.publicIp === null || (typeof state.publicIp === "string" && strictIpv4(state.publicIp))) &&
    (state.domain === undefined || typeof state.domain === "string") &&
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

// The initial state, written before the first write: the birth value pinned, nothing else yet.
export function initialLightsailState(
  config: EveLightsailConfig, birth: string,
): EveLightsailTargetState {
  return {
    schemaVersion: 1, account: config.account, region: config.region, birth,
    instanceArn: null, staticIpArn: null, publicIp: null,
  };
}

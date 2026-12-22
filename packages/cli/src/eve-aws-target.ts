import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { awsPartition, type AwsConfig } from "./eve-aws-config.js";
import {
  AWS_UUID, assertAwsSelector, awsFailure, awsProjectId, awsStackName,
  type AwsDeployment, type AwsSelector, type AwsTargetIdentity,
} from "./eve-aws-contract.js";
import type { EveTargetLock, EveTargetStateLayout } from "./eve-target-state.js";
import { acquireEveTargetLock, eveTargetFoldersLocal, releaseEveTargetLock } from "./eve-target-state.js";
import { EveCliError } from "./eve.js";

// The one durable record of an AWS target: a single JSON document per environment and name, written atomically.
// Everything else about the target is read live from AWS at command time; an interrupted command is continued by
// running the same command again, which recomputes each step's preconditions from the live stack instead of
// replaying local records. The file pins what live reads cannot prove on their own: the birth instance the
// instance-scoped names embed, the network and database the deployment was configured with, and the retained
// storage the operator is still paying for, with the creation times recorded before the stack delete.

export interface AwsRetainedEntry {
  readonly logicalId: string;
  readonly kind: `AWS::${string}::${string}`;
  readonly id: string;
  /** The creation time read before the stack delete; absent for members that were already gone then. */
  readonly createdAt?: string;
}

export interface AwsTargetNetwork {
  readonly vpc: string;
  readonly subnets: readonly string[];
  readonly hostname: string;
  readonly certificateArn: string;
  readonly dbSecurityGroup?: string;
}

export interface AwsTargetState {
  readonly schemaVersion: 1;
  readonly account: string;
  readonly region: string;
  readonly instance: string;
  readonly stackName: string;
  /** The live stack's ARN, or null after a proved destroy. */
  readonly stackId: string | null;
  /** The network the birth was built with, or absent when nothing recorded one — an adopted target's destroy
   *  never saves the config's values for a deployment they were not read back from. */
  readonly network?: AwsTargetNetwork;
  /** The database the deployment was configured with. Empty when the state was written by a destroy that never
   *  read one — an adopted target has no proved fingerprint — and such a state can never match a deploy's own. */
  readonly databaseFingerprint: string;
  readonly retained: readonly AwsRetainedEntry[];
  /** Set once a stack delete is proved, whether this command sent it or an earlier one did. It is what tells a
   *  completed destroy apart from a create that never landed, and only the former starts the next deploy on a
   *  fresh instance. */
  readonly destroyed?: true;
  /** Written before a first CreateStack is sent and cleared only when the create's exact stack id is pinned.
   *  While it stands with no pinned id, the create's answer is unresolved and never ages into certainty:
   *  no amount of time or name misses certifies absence — only a pinned id, an owner- and nonce-verified read,
   *  or the operator reconciling by hand ends it. */
  readonly createPending?: string;
  /** The last proved serving deployment. */
  readonly lastDeployment?: AwsDeployment;
}

interface AwsStateLayout extends EveTargetStateLayout {
  readonly selector: AwsSelector;
}

function invalid(message: string): never {
  throw awsFailure("EVE_AWS_TARGET_STATE_INVALID", message);
}

function matches(value: unknown, expected: RegExp): value is string {
  return typeof value === "string" && expected.test(value);
}

export function awsLayout(selector: AwsSelector): AwsStateLayout {
  assertAwsSelector(selector);
  if (!isAbsolute(selector.projectRoot)) invalid("The AWS state needs a canonical project root.");
  const artifactRoot = join(selector.projectRoot, ".eden");
  const deploymentRoot = join(artifactRoot, "eve-deploy", "providers", "aws");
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
    return invalid("An AWS target state path could not be inspected.");
  }
}

async function verifyDirectory(path: string, required: boolean): Promise<void> {
  const info = await fileInfo(path);
  if (info === undefined && !required) return;
  if (info?.isDirectory() !== true || await realpath(path).catch(() => undefined) !== path) {
    invalid("The AWS target state directory is not a contained directory.");
  }
}

export async function verifyAwsLayout(layout: AwsStateLayout): Promise<void> {
  await verifyDirectory(layout.selector.projectRoot, true);
  const { artifactRoot, deploymentRoot, lockRoot, targetRoot, generationsRoot } = layout;
  for (const path of [
    artifactRoot, dirname(dirname(deploymentRoot)), dirname(deploymentRoot), deploymentRoot,
    lockRoot, dirname(targetRoot), targetRoot, generationsRoot,
  ]) await verifyDirectory(path, false);
  if (!await eveTargetFoldersLocal(layout)) invalid("The AWS target state escaped its project boundary.");
}

export async function acquireAwsTargetLock(
  layout: AwsStateLayout, operation: "deploy" | "destroy", operationNonce: string,
): Promise<EveTargetLock> {
  if (!matches(operationNonce, AWS_UUID)) invalid("The AWS operation lock needs an exact operation UUID.");
  await verifyAwsLayout(layout);
  try {
    return await acquireEveTargetLock(layout, layout.pointerKey,
      () => json({ schemaVersion: 1, target: "aws", operation, operationNonce, pid: process.pid }),
      () => new EveCliError({
        code: "EVE_DEPLOY_BUSY", message: "This project already has an AWS operation lock.", source: "aws",
        remediation: "Another AWS command for this target is running or stopped without releasing its lock. " +
          "Wait for it, or remove the stale lock file only when no such command can still be running, then retry.",
      }));
  } catch (error: unknown) {
    if (error instanceof EveCliError) throw error;
    return invalid("The AWS target lock could not be written exclusively.");
  }
}

export async function releaseAwsTargetLock(layout: AwsStateLayout, lock: EveTargetLock): Promise<boolean> {
  await verifyAwsLayout(layout);
  if (lock.path !== join(layout.lockRoot, `${layout.pointerKey}.lock`) ||
      (await fileInfo(lock.path))?.isFile() !== true) return false;
  return releaseEveTargetLock(lock).catch(() => false);
}

function json(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function targetStatePath(layout: AwsStateLayout): string {
  return join(layout.targetRoot, "target.json");
}

function isoDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function validRetained(value: unknown): value is readonly AwsRetainedEntry[] {
  return Array.isArray(value) && value.every((entry) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
    exactKeys(entry, ["logicalId", "kind", "id", "createdAt"]) &&
    matches((entry as AwsRetainedEntry).logicalId, /^[A-Za-z][A-Za-z0-9]{0,254}$/u) &&
    matches((entry as AwsRetainedEntry).kind, /^AWS::[A-Za-z0-9:]{1,128}$/u) &&
    matches((entry as AwsRetainedEntry).id, /^[\w.:/+-]{1,1024}$/u) &&
    ((entry as AwsRetainedEntry).createdAt === undefined || isoDate((entry as AwsRetainedEntry).createdAt)));
}

function validNetwork(value: unknown): value is AwsTargetNetwork {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const network = value as AwsTargetNetwork;
  return exactKeys(network, ["vpc", "subnets", "hostname", "certificateArn", "dbSecurityGroup"]) &&
    typeof network.vpc === "string" && Array.isArray(network.subnets) &&
    network.subnets.every((subnet) => typeof subnet === "string") &&
    typeof network.hostname === "string" && typeof network.certificateArn === "string" &&
    (network.dbSecurityGroup === undefined || typeof network.dbSecurityGroup === "string");
}

function validDeployment(value: unknown): value is AwsDeployment {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const deployment = value as AwsDeployment;
  return deployment.status === "deployed" && typeof deployment.origin === "string" &&
    typeof deployment.stackId === "string" && typeof deployment.taskDefinitionArn === "string" &&
    typeof deployment.taskArn === "string" && matches(deployment.imageDigest, /^sha256:[a-f0-9]{64}$/u) &&
    deployment.dns !== null && typeof deployment.dns === "object" &&
    (deployment.dns.status === "verified" || deployment.dns.status === "pending");
}

// The target state exactly as written: every field checked, nothing extra accepted. A file that is missing reads as
// undefined; one that does not parse or does not validate is never operated on.
export function parseAwsTargetState(value: unknown, selector: AwsSelector): AwsTargetState | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid("The AWS target state is not a JSON object.");
  const state = value as AwsTargetState;
  if (!exactKeys(state, ["schemaVersion", "account", "region", "instance", "stackName", "stackId", "network",
    "databaseFingerprint", "retained", "destroyed", "createPending", "lastDeployment"])) {
    invalid("The AWS target state carries unknown or incomplete fields.");
  }
  if (state.schemaVersion !== 1) invalid("The AWS target state schema version is not one Eden writes.");
  if (!matches(state.account, /^\d{12}$/u) || typeof state.region !== "string" || state.region.length === 0 ||
      !matches(state.instance, AWS_UUID) || state.stackName !== awsStackName(selector) ||
      (state.stackId !== null && typeof state.stackId !== "string") ||
      typeof state.databaseFingerprint !== "string" ||
      (state.destroyed !== undefined && state.destroyed !== true) ||
      (state.createPending !== undefined && !isoDate(state.createPending)) ||
      (state.network !== undefined && !validNetwork(state.network)) || !validRetained(state.retained) ||
      (state.lastDeployment !== undefined && !validDeployment(state.lastDeployment))) {
    invalid("The AWS target state does not match this project, selector and schema.");
  }
  return state;
}

export async function readAwsTargetState(layout: AwsStateLayout): Promise<AwsTargetState | undefined> {
  await verifyAwsLayout(layout);
  const path = targetStatePath(layout);
  const info = await fileInfo(path);
  if (info === undefined) return undefined;
  if (!info.isFile()) invalid("The AWS target state is not a regular file.");
  const text = await readFile(path, "utf8").catch(() => invalid("The AWS target state could not be read."));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    invalid("The AWS target state does not parse as JSON.");
  }
  return parseAwsTargetState(parsed, layout.selector);
}

// The atomic write: the whole document to a temporary sibling, fsync, rename over the target, fsync the directory.
// A reader either sees the previous state or this one, never a part of either.
export async function writeAwsTargetState(layout: AwsStateLayout, state: AwsTargetState): Promise<void> {
  parseAwsTargetState(JSON.parse(JSON.stringify(state)), layout.selector);
  await mkdir(layout.targetRoot, { recursive: true });
  await verifyAwsLayout(layout);
  const path = targetStatePath(layout);
  const staged = `${path}.tmp-${process.pid}-${randomToken()}`;
  const contents = json(state);
  const handle = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    .catch(() => invalid("The AWS target state could not be staged for writing."));
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close().catch(() => undefined);
  }
  try {
    await rename(staged, path);
  } catch {
    await rm(staged, { force: true }).catch(() => undefined);
    invalid("The AWS target state could not be written atomically.");
  }
  const directory = await open(dirname(path), constants.O_RDONLY).catch(() => undefined);
  if (directory !== undefined) {
    await directory.sync().catch(() => undefined);
    await directory.close().catch(() => undefined);
  }
}

function randomToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// The network fields a target pins at birth: a later command whose config does not match them is refused before any
// write, since the live stack embeds the birth network and a stack update must never silently migrate it.
export function awsTargetNetwork(config: AwsConfig): AwsTargetNetwork {
  const { vpc, subnets, hostname, certificateArn, dbSecurityGroup } = config;
  return { vpc, subnets: [...subnets], hostname, certificateArn, ...(dbSecurityGroup === undefined ? {} : { dbSecurityGroup }) };
}

// The network the birth was built on, as one fixed string the stack itself can carry as a tag: subnets sorted,
// no secret-bearing field. Compared against the live stack when there is no state file, so an ephemeral checkout
// cannot adopt a foreign database or network by accident.
export function awsNetworkFingerprint(config: AwsConfig): string {
  const network = awsTargetNetwork(config);
  return createHash("sha256").update(JSON.stringify({ ...network, subnets: [...network.subnets].sort() })).digest("hex");
}

export function requireAwsTargetNetwork(state: AwsTargetState, config: AwsConfig): void {
  // Nothing recorded means nothing to match against: an adopted target's state never saved the config's values,
  // and the empty database fingerprint refuses the deploy on its own.
  if (state.network === undefined) return;
  const wanted = awsTargetNetwork(config);
  if (JSON.stringify({ ...state.network, subnets: [...(state.network.subnets ?? [])].sort() }) !==
      JSON.stringify({ ...wanted, subnets: [...wanted.subnets].sort() })) {
    throw awsFailure("EVE_AWS_CONFIG_INVALID", "The AWS config does not match the network, certificate and hostname the recorded deployment pins.");
  }
}

export function requireAwsTargetScope(state: AwsTargetState, config: AwsConfig): void {
  if (state.account !== config.account || state.region !== config.region) {
    throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "AWS account and region must match the recorded stack scope.");
  }
}

// Whether the recorded stack id belongs to the recorded scope and name.
export function awsTargetStackId(state: AwsTargetState): string | null {
  if (state.stackId === null) return null;
  const stem = `arn:${awsPartition(state.region)}:cloudformation:${state.region}:${state.account}:stack/${state.stackName}/`;
  if (!state.stackId.startsWith(stem) || !AWS_UUID.test(state.stackId.slice(stem.length))) {
    invalid("The AWS target state stack id does not belong to the recorded scope and name.");
  }
  return state.stackId;
}

export function awsTargetIdentity(selector: AwsSelector, instance: string): AwsTargetIdentity {
  return { environment: selector.environment, name: selector.name, projectId: awsProjectId(selector.projectRoot), instance };
}

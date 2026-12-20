import { randomUUID } from "node:crypto";
import { mkdir, lstat, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { AWS_ERROR_CODE, type AwsWriteResponse, isAwsFailureShown, isAwsStackRefusal } from "./eve-aws-api.js";
import { awsPartition, isAwsHostname, parseAwsConfig, type AwsConfig } from "./eve-aws-config.js";
import {
  AWS_DIGEST, AWS_GENERATION_ID, AWS_PROJECT_ID, AWS_ROLE_ID, AWS_UUID, assertAwsSelector, awsFailure, awsIdentityTags,
  awsProjectId, awsResourceNames, awsStackName, type AwsDeployment, type AwsSelector, type AwsTargetIdentity,
} from "./eve-aws-contract.js";
import { validateAwsSecretKeys } from "./eve-aws-template.js";
import { EveCliError } from "./eve.js";
import {
  acquireEveTargetLock, eveGenerationStateWriter, eveTargetFoldersLocal, eveTargetStateWriter, readEvidenceFile,
  readEveTargetPointer, releaseEveTargetLock, writeExclusiveEvidence, type EveTargetLock, type EveTargetStateLayout,
} from "./eve-target-state.js";

interface AwsStateLayout extends EveTargetStateLayout {
  readonly selector: AwsSelector;
}

interface AwsStackScope {
  readonly account: string;
  readonly region: string;
  readonly cfnRoleArn: string | null;
  readonly cfnRoleId?: string;
}

type AwsNetwork = Pick<AwsConfig, "vpc" | "subnets" | "hostname" | "certificateArn" | "dbSecurityGroup">;

interface AwsIntentBase extends AwsTargetIdentity {
  readonly schemaVersion: 1;
  readonly target: "aws";
  readonly generationId: string;
  readonly priorGenerationId: string | null;
  readonly operationNonce: string;
  readonly scope: AwsStackScope;
  readonly network: AwsNetwork;
  readonly stackName: string;
  readonly stackId: string | null;
  readonly templateDigest: string;
}

export type AwsIntent = AwsIntentBase & (
  | {
    readonly operation: "deploy";
    readonly candidate: { readonly sourceDigest: string; readonly outputDigest: string; readonly imageId: string };
    readonly databaseFingerprint: string;
    readonly secretVersion: string;
    readonly secretKeys: readonly string[];
  }
  | { readonly operation: "destroy"; readonly stackId: string; readonly priorGenerationId: string | null }
);

export interface AwsNativeIdentity {
  readonly logicalId: string;
  readonly kind: `AWS::${string}::${string}`;
  readonly id: string;
  readonly parentId?: string;
  readonly birth?: { readonly roleId: string } | { readonly createdAt: string };
  readonly configuration?: string;
}

/** The most mutations one transaction's journal holds: receipts are numbered with four digits. */
export const AWS_MAX_MUTATIONS = 9999;

const MUTATIONS = {
  foundation: ["CreateStack"],
  quiesce: ["UpdateStack"],
  image: ["InitiateLayerUpload", "UploadLayerPart", "CompleteLayerUpload", "PutImage"],
  secret: ["PutSecretValue"],
  candidate: ["UpdateStack"],
  connectivity: ["RunTask"],
  migration: ["RunTask"],
  activate: ["UpdateStack"],
  untag: ["BatchDeleteImage"],
  delete: ["DeleteStack"],
} as const;

export type AwsReceiptFields = {
  readonly stackId?: string;
  readonly templateDigest?: string;
  readonly desiredCount?: 0 | 1;
  readonly repositoryArn?: string;
  readonly imageTag?: string;
  readonly imageDigest?: string;
  readonly imageConfigDigest?: string;
  readonly layerDigest?: string;
  readonly layerSize?: number;
  readonly uploadId?: string;
  readonly firstByte?: number;
  readonly lastByte?: number;
  readonly secretArn?: string;
  readonly secretVersion?: string;
  readonly taskDefinitionArn?: string;
  readonly taskArn?: string;
  readonly startedBy?: string;
  readonly eniId?: string;
  readonly exitCode?: number;
  readonly predecessorTaskArns?: readonly string[];
  readonly resources?: readonly AwsNativeIdentity[];
  /** Marks the DeleteStack that removed a first create CloudFormation had already rolled back. */
  readonly rolledBackCreate?: true;
};

export type AwsPhaseReceipt = {
  [Phase in keyof typeof MUTATIONS]: {
    readonly phase: Phase;
    readonly action: (typeof MUTATIONS)[Phase][number];
    readonly sequence: number;
    readonly requestToken: string;
    readonly fields: AwsReceiptFields;
  };
}[keyof typeof MUTATIONS];

export interface AwsPromotion {
  readonly deployment: AwsDeployment;
  readonly templateDigest: string;
  readonly secretArn: string;
  readonly imageTag: string;
  readonly eniId: string;
  readonly resources: readonly AwsNativeIdentity[];
}

export interface AwsTombstone {
  readonly deleted: readonly AwsNativeIdentity[];
  readonly retained: readonly AwsNativeIdentity[];
}

const ARN = /^arn:[a-z-]+:[a-z0-9-]+:[a-z0-9-]*:\d{12}:[A-Za-z0-9_+=,.@:/-]+$/u;
const NATIVE_ID = /^[A-Za-z0-9_+=,.@/-]{1,512}$/u;
const ROLE_POLICY_ID = /^[A-Za-z0-9_+=,.@-]{1,128}\|[A-Za-z0-9_+=,.@-]{1,128}$/u;
const ENI = /^eni-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const SERVICE_TASK = /^arn:[a-z-]+:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/u;
const DEFINITION = /^arn:[a-z-]+:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:[1-9]\d*$/u;
const SECRET = /^arn:[a-z-]+:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9_+=,.@/-]+-[A-Za-z0-9]{6}$/u;
const REPO = /^arn:[a-z-]+:ecr:[a-z0-9-]+:\d{12}:repository\/[a-z0-9/-]+$/u;

function unproven(message: string): never {
  throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", message);
}

function matches(value: unknown, expected: RegExp): value is string {
  return typeof value === "string" && expected.test(value);
}

export function awsLayout(selector: AwsSelector): AwsStateLayout {
  assertAwsSelector(selector);
  if (!isAbsolute(selector.projectRoot)) unproven("The AWS state needs a canonical project root.");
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
    return unproven("An AWS evidence path could not be inspected.");
  }
}

async function verifyDirectory(path: string, required: boolean): Promise<void> {
  const info = await fileInfo(path);
  if (info === undefined && !required) return;
  if (info?.isDirectory() !== true || await realpath(path).catch(() => undefined) !== path) {
    unproven("The AWS evidence directory is not a contained directory.");
  }
}

export async function verifyAwsLayout(layout: AwsStateLayout): Promise<void> {
  await verifyDirectory(layout.selector.projectRoot, true);
  const { artifactRoot, deploymentRoot, lockRoot, targetRoot, generationsRoot } = layout;
  for (const path of [
    artifactRoot, dirname(dirname(deploymentRoot)), dirname(deploymentRoot), deploymentRoot,
    lockRoot, dirname(targetRoot), targetRoot, generationsRoot,
  ]) await verifyDirectory(path, false);
  if (!await eveTargetFoldersLocal(layout)) unproven("The AWS target state escaped its project boundary.");
}

export async function acquireAwsTargetLock(
  layout: AwsStateLayout, operation: AwsIntent["operation"], operationNonce: string,
): Promise<EveTargetLock> {
  if (!matches(operationNonce, AWS_UUID)) unproven("The AWS mutation lock needs an exact operation UUID.");
  await verifyAwsLayout(layout);
  try {
    return await acquireEveTargetLock(layout, layout.pointerKey,
      () => json({ schemaVersion: 1, target: "aws", operation, operationNonce, pid: process.pid }),
      () => new EveCliError({
        code: "EVE_DEPLOY_BUSY", message: "This project already has an AWS mutation lock.", source: "aws",
        remediation: "Inspect the exact local lock and AWS receipts; do not steal a running or stale reservation.",
      }));
  } catch (error: unknown) {
    if (error instanceof EveCliError) throw error;
    return unproven("The AWS target lock could not be written exclusively.");
  }
}

export async function releaseAwsTargetLock(layout: AwsStateLayout, lock: EveTargetLock): Promise<boolean> {
  await verifyAwsLayout(layout);
  if (lock.path !== join(layout.lockRoot, `${layout.pointerKey}.lock`) ||
      (await fileInfo(lock.path))?.isFile() !== true) return false;
  return releaseEveTargetLock(lock).catch(() => false);
}

export async function readAwsCurrent(layout: AwsStateLayout): Promise<{ readonly generationId: string; readonly pointer: string } | undefined> {
  await verifyAwsLayout(layout);
  const path = join(layout.targetRoot, "CURRENT");
  const before = await readEveTargetPointer(layout.targetRoot);
  const info = await fileInfo(path);
  if (info === undefined && before === undefined && await readEveTargetPointer(layout.targetRoot) === undefined) return undefined;
  const link = info?.isSymbolicLink() === true ? await readlink(path).catch(() => "") : "";
  const id = link.slice("generations/".length);
  if (before === undefined || !link.startsWith("generations/") || !AWS_GENERATION_ID.test(id)) {
    unproven("AWS CURRENT does not point to a contained generation.");
  }
  await verifyDirectory(join(layout.generationsRoot, id), true);
  if (await readEveTargetPointer(layout.targetRoot) !== before) unproven("AWS CURRENT changed while it was read.");
  return { generationId: id, pointer: before };
}

function stackIdMatches(scope: AwsStackScope, stackName: string, id: unknown): id is string {
  const stem = `arn:${awsPartition(scope.region)}:cloudformation:${scope.region}:${scope.account}:stack/${stackName}/`;
  return typeof id === "string" && id.startsWith(stem) && AWS_UUID.test(id.slice(stem.length));
}

function json(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function birthRecord(layout: AwsStateLayout, priorDestroy: string | null, instance: string) {
  if (!matches(instance, AWS_UUID)) unproven("The AWS birth is missing its exact instance ID.");
  const { projectRoot, name, environment } = layout.selector;
  return { schemaVersion: 1, target: "aws", priorDestroy, identity: { projectId: awsProjectId(projectRoot), environment, name, instance } };
}

async function readAwsBirth(layout: AwsStateLayout, priorDestroy: string | null) {
  const path = join(layout.targetRoot, `birth-${priorDestroy ?? "initial"}.json`);
  const text = await readEvidenceFile(path);
  if (text === undefined && await fileInfo(path) === undefined) return { path };
  try {
    const record = birthRecord(layout, priorDestroy, (JSON.parse(text ?? "null") as { identity: AwsTargetIdentity }).identity.instance);
    if (json(record) === text) return { path, record };
  } catch {
    return unproven("The AWS birth record cannot be read safely.");
  }
  return unproven("The AWS birth record does not match this project and selector.");
}

export async function pinAwsBirth(
  layout: AwsStateLayout, { current, generations }: Awaited<ReturnType<typeof readAwsHistory>>,
): Promise<AwsTargetIdentity> {
  const tip = generations[0];
  const active = tip !== undefined && (tip.tombstone === undefined || current !== undefined);
  const founder = active && generations.find(({ intent }) => intent.stackId === null && intent.instance === tip.intent.instance);
  if (active && !founder) unproven("The exact AWS birth has no founding intent.");
  const priorDestroy = founder ? founder.intent.priorGenerationId : tip?.intent.generationId ?? null;
  const requireInstance = (identity: AwsTargetIdentity) => {
    if (founder ? founder.intent.instance !== identity.instance : generations.some(({ intent }) => intent.instance === identity.instance)) {
      unproven("The pinned AWS instance does not match the selected birth.");
    }
    return identity;
  };
  await verifyAwsLayout(layout);
  const { path, record } = await readAwsBirth(layout, priorDestroy);
  if (record !== undefined) return requireInstance(record.identity);
  if (active) unproven("The existing AWS birth lost its pinned instance.");
  const reserved = birthRecord(layout, priorDestroy, randomUUID());
  requireInstance(reserved.identity);
  await mkdir(layout.targetRoot, { recursive: true, mode: 0o700 })
    .catch(() => unproven("The AWS birth record directory could not be created."));
  await verifyAwsLayout(layout);
  try {
    await writeExclusiveEvidence(path, json(reserved));
    return reserved.identity;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") unproven("The AWS birth record could not be pinned exclusively.");
    const winner = (await readAwsBirth(layout, priorDestroy)).record?.identity;
    if (winner === undefined) unproven("The concurrent AWS birth did not leave a pinned instance.");
    return requireInstance(winner);
  }
}

function intentEvidence(layout: AwsStateLayout, value: AwsIntent): AwsIntent {
  const { generationId, priorGenerationId, operationNonce, scope, network, stackName, stackId, templateDigest } = value;
  const { environment, name, projectRoot } = layout.selector;
  awsIdentityTags(value);
  if (value.target !== "aws" || value.schemaVersion !== 1 || value.projectId !== awsProjectId(projectRoot) ||
      value.environment !== environment || value.name !== name || !matches(generationId, AWS_GENERATION_ID) ||
      (priorGenerationId !== null && (!matches(priorGenerationId, AWS_GENERATION_ID) || priorGenerationId === generationId)) ||
      !matches(operationNonce, AWS_UUID) || !matches(templateDigest, AWS_PROJECT_ID) ||
      stackName !== awsStackName(layout.selector) ||
      (stackId !== null && !stackIdMatches(scope, stackName, stackId))) {
    unproven("The AWS intent does not match this project, selector and exact stack generation.");
  }
  const config = parseAwsConfig(JSON.stringify({
    account: scope.account, region: scope.region, cfnRoleArn: scope.cfnRoleArn === null ? undefined : scope.cfnRoleArn,
    vpc: network.vpc, subnets: network.subnets, hostname: network.hostname,
    certificateArn: network.certificateArn, dbSecurityGroup: network.dbSecurityGroup,
  }));
  if (config.cfnRoleArn === undefined ? scope.cfnRoleId !== undefined : !matches(scope.cfnRoleId, AWS_ROLE_ID)) {
    unproven("The AWS intent does not prove the configured CloudFormation role's birth identity.");
  }
  const evidence = {
    schemaVersion: 1 as const, target: "aws" as const,
    generationId, priorGenerationId, operationNonce, stackName, stackId, templateDigest,
    projectId: value.projectId, environment, name, instance: value.instance,
    scope: { account: config.account, region: config.region, cfnRoleArn: config.cfnRoleArn ?? null,
      ...(scope.cfnRoleId === undefined ? {} : { cfnRoleId: scope.cfnRoleId }) },
    network: {
      vpc: config.vpc, subnets: config.subnets, hostname: config.hostname, certificateArn: config.certificateArn,
      ...(config.dbSecurityGroup === undefined ? {} : { dbSecurityGroup: config.dbSecurityGroup }),
    },
  };
  if (value.operation === "destroy") {
    if (stackId === null) unproven("An AWS destroy intent requires the exact stack ID.");
    return { ...evidence, operation: "destroy", stackId };
  }
  const { candidate, databaseFingerprint, secretVersion, secretKeys } = value;
  if (value.operation !== "deploy" ||
      !matches(candidate.sourceDigest, AWS_PROJECT_ID) || !matches(candidate.outputDigest, AWS_PROJECT_ID) ||
      !matches(candidate.imageId, AWS_DIGEST) || !matches(databaseFingerprint, AWS_PROJECT_ID) ||
      !matches(secretVersion, AWS_UUID)) unproven("The AWS deploy intent needs verified candidate, database and secret identities.");
  validateAwsSecretKeys(secretKeys);
  return {
    ...evidence, operation: "deploy", databaseFingerprint, secretVersion, secretKeys: [...secretKeys].sort(),
    candidate: { sourceDigest: candidate.sourceDigest, outputDigest: candidate.outputDigest, imageId: candidate.imageId },
  };
}

function nativeEvidence(resources: readonly AwsNativeIdentity[]): AwsNativeIdentity[] {
  return resources.map(({ logicalId, kind, id, parentId, birth, configuration }) => {
    if (!matches(logicalId, /^[A-Za-z][A-Za-z0-9]{0,254}$/u) || !matches(kind, /^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/u) ||
        (!matches(id, ARN) && !matches(id, NATIVE_ID) && !(kind === "AWS::IAM::RolePolicy" && ROLE_POLICY_ID.test(id))) ||
        (parentId !== undefined && !matches(parentId, ARN) && !matches(parentId, NATIVE_ID)) ||
        (configuration !== undefined && !matches(configuration, AWS_PROJECT_ID))) {
      unproven("An AWS inventory entry does not identify an exact native resource and parent.");
    }
    if (birth !== undefined && ("roleId" in birth
        ? !matches(birth.roleId, AWS_ROLE_ID)
        : !matches(birth.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u))) {
      unproven("An AWS inventory entry has an invalid birth identity.");
    }
    return {
      logicalId, kind, id,
      ...(parentId === undefined ? {} : { parentId }),
      ...(birth === undefined ? {} : { birth: "roleId" in birth ? { roleId: birth.roleId } : { createdAt: birth.createdAt } }),
      ...(configuration === undefined ? {} : { configuration }),
    };
  });
}

function receiptFields(intent: AwsIntent, fields: AwsReceiptFields): Record<string, unknown> {
  const partition = awsPartition(intent.scope.region);
  const { account, region } = intent.scope;
  const names = awsResourceNames(intent);
  const scoped = (service: string, path: string) => `arn:${partition}:${service}:${region}:${account}:${path}`;
  const patterns = {
    templateDigest: AWS_PROJECT_ID, repositoryArn: REPO, imageTag: AWS_GENERATION_ID, imageDigest: AWS_DIGEST,
    imageConfigDigest: AWS_DIGEST, layerDigest: AWS_DIGEST, uploadId: /^[a-zA-Z0-9_-]{16,128}$/u,
    secretArn: SECRET, secretVersion: AWS_UUID, taskDefinitionArn: DEFINITION, taskArn: SERVICE_TASK, startedBy: AWS_UUID, eniId: ENI,
  } as const;
  const exact: Record<string, unknown> = {};
  for (const key of Object.keys(patterns) as (keyof typeof patterns)[]) {
    const value = fields[key];
    if (value === undefined) continue;
    if (!matches(value, patterns[key])) {
      unproven("An AWS phase receipt has an invalid identity or out-of-scope ARN.");
    }
    exact[key] = value;
  }
  if ((fields.repositoryArn !== undefined && fields.repositoryArn !== scoped("ecr", `repository/${names.repository}`)) ||
      (fields.secretArn !== undefined && !fields.secretArn.startsWith(scoped("secretsmanager", `secret:${names.secret}-`))) ||
      (fields.taskArn !== undefined && !fields.taskArn.startsWith(scoped("ecs", `task/${names.cluster}/`))) ||
      (fields.taskDefinitionArn !== undefined && ![names.serviceFamily, names.migrationFamily, names.connectivityFamily]
        .some((name) => fields.taskDefinitionArn!.startsWith(scoped("ecs", `task-definition/${name}:`))))) {
    unproven("An AWS phase receipt names a resource outside this target.");
  }
  for (const key of ["firstByte", "lastByte", "exitCode", "desiredCount", "layerSize"] as const) {
    const value = fields[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0 || (key === "desiredCount" && value !== 0 && value !== 1) ||
        (key === "layerSize" && value === 0)) {
      unproven("An AWS phase receipt has an invalid count, offset or exit code.");
    }
    exact[key] = value;
  }
  if (fields.stackId !== undefined) {
    if (!stackIdMatches(intent.scope, intent.stackName, fields.stackId) ||
        (intent.stackId !== null && fields.stackId !== intent.stackId)) unproven("An AWS phase receipt names another stack.");
    exact.stackId = fields.stackId;
  }
  if (fields.predecessorTaskArns !== undefined) {
    const arns = fields.predecessorTaskArns;
    if (!Array.isArray(arns) || arns.length > 1_000 || new Set(arns).size !== arns.length ||
        arns.some((id) => !matches(id, SERVICE_TASK) || !id.startsWith(scoped("ecs", `task/${names.cluster}/`)))) {
      unproven("An AWS stack request has an invalid or out-of-scope predecessor task.");
    }
    exact.predecessorTaskArns = arns;
  }
  if (fields.resources !== undefined) exact.resources = nativeEvidence(fields.resources);
  if (fields.rolledBackCreate === true) exact.rolledBackCreate = true;
  else if (fields.rolledBackCreate !== undefined) unproven("The AWS phase receipt has an unknown rolled-back marker.");
  if (Object.keys(exact).length === 0) unproven("The AWS phase receipt contains no expected or observed identity.");
  return exact;
}

function receiptEvidence(intent: AwsIntent, receipt: AwsPhaseReceipt) {
  const { phase, action, sequence, requestToken, fields } = receipt;
  const actions: readonly string[] | undefined = Object.hasOwn(MUTATIONS, phase) ? MUTATIONS[phase] : undefined;
  if (!actions?.includes(action) || !Number.isInteger(sequence) || sequence < 1 || sequence > AWS_MAX_MUTATIONS ||
      !matches(requestToken, AWS_UUID) || requestToken === intent.operationNonce) {
    unproven("The AWS phase receipt needs a known mutation, sequence and exact request token.");
  }
  return { ...requestIdentity(intent, receipt), fields: receiptFields(intent, fields) };
}

function requestIdentity(intent: AwsIntent, request: AwsPhaseReceipt) {
  return {
    schemaVersion: 1, target: "aws", generationId: intent.generationId, operationNonce: intent.operationNonce,
    phase: request.phase, action: request.action, sequence: request.sequence, requestToken: request.requestToken,
  };
}

function responseShape(response: AwsWriteResponse, resend: boolean): Record<string, unknown> {
  const { kind } = response;
  if (kind === "acknowledged" && !resend) return { kind };
  if (kind === "unknown") {
    if (response.failure !== undefined && !isAwsFailureShown(response.failure)) unproven("The AWS response does not have an exact safe outcome.");
    // Only a first send with no AWS answer can carry the answer to its one same-token resend.
    if (response.resend !== undefined && resend) unproven("The AWS response does not have an exact safe outcome.");
    return { kind, ...(response.failure === undefined ? {} : { failure: response.failure }),
      ...(response.resend === undefined ? {} : { resend: responseShape(response.resend, true) }) };
  }
  if (kind !== "service-error" || !matches(response.code, AWS_ERROR_CODE) || !Number.isInteger(response.httpStatus) ||
      response.httpStatus < 400 || response.httpStatus > 599 || (response.fault !== "client" && response.fault !== "server") ||
      (response.retryable !== undefined && response.retryable !== true)) unproven("The AWS response does not have an exact safe outcome.");
  return { kind, code: response.code, httpStatus: response.httpStatus, fault: response.fault,
    ...(response.retryable === undefined ? {} : { retryable: true }) };
}

function responseEvidence(intent: AwsIntent, request: AwsPhaseReceipt, response: AwsWriteResponse) {
  return { ...requestIdentity(intent, request), response: responseShape(response, false) };
}

function promotionEvidence(intent: AwsIntent, promotion: AwsPromotion): AwsPromotion {
  if (intent.operation !== "deploy") unproven("Only an AWS deploy generation can be promoted.");
  const { deployment, templateDigest, secretArn, imageTag, eniId, resources } = promotion;
  const { status, origin, dns, stackId, taskDefinitionArn, taskArn, imageDigest } = deployment;
  receiptFields(intent, { stackId, taskDefinitionArn, taskArn, imageDigest, secretArn, templateDigest, imageTag, eniId });
  if (status !== "deployed" || origin !== `https://${intent.network.hostname}` ||
      (dns.status !== "pending" && dns.status !== "verified") || dns.record.name !== intent.network.hostname ||
      dns.record.type !== "CNAME" || !isAwsHostname(dns.record.value) || imageTag !== intent.generationId || resources.length === 0) {
    unproven("The AWS promotion needs the exact proved deployment, DNS record and native inventory.");
  }
  return {
    templateDigest, secretArn, imageTag, eniId, resources: nativeEvidence(resources),
    deployment: {
      status, origin, stackId, taskDefinitionArn, taskArn, imageDigest,
      dns: { status: dns.status, record: { name: dns.record.name, type: "CNAME", value: dns.record.value } },
    },
  };
}

function tombstoneEvidence(intent: AwsIntent, tombstone: AwsTombstone) {
  if (intent.operation !== "destroy") unproven("Only an AWS destroy generation can write a tombstone.");
  return {
    stackId: intent.stackId, deleted: nativeEvidence(tombstone.deleted), retained: nativeEvidence(tombstone.retained),
  };
}

export interface AwsGenerationEvidence {
  readonly intent: AwsIntent;
  readonly receipts: readonly AwsPhaseReceipt[];
  readonly pending?: AwsPhaseReceipt;
  readonly response?: AwsWriteResponse;
  readonly notLanded?: AwsPhaseReceipt;
  /** The members a rolled-back first create retained, recorded with its proved delete. */
  readonly retained?: readonly AwsNativeIdentity[];
  readonly promotion?: AwsPromotion;
  readonly tombstone?: AwsTombstone;
}

function followsAwsReceipt(intent: AwsIntent, previous: AwsPhaseReceipt | undefined, next: AwsPhaseReceipt): boolean {
  if (previous === undefined) {
    return next.phase === (intent.stackId === null ? "foundation" : "quiesce") &&
      next.fields.stackId === (intent.stackId ?? undefined) &&
      next.fields.templateDigest === intent.templateDigest && next.fields.desiredCount === 0;
  }
  if (intent.operation === "destroy") {
    return (previous.phase === "quiesce" || previous.phase === "untag") && (next.phase === "untag" || next.phase === "delete");
  }
  switch (previous.phase) {
    case "foundation":
    case "quiesce": return next.phase === "image" ||
      (previous.phase === "foundation" && previous.fields.rolledBackCreate === true &&
        next.phase === "delete" && next.fields.rolledBackCreate === true);
    case "image": return next.phase === (previous.action === "PutImage" ? "secret" : "image");
    case "secret": return next.phase === "candidate";
    case "candidate": return next.phase === "connectivity";
    case "connectivity": return previous.fields.exitCode === 0 && next.phase === "migration";
    case "migration": return previous.fields.exitCode === 0 && next.phase === "activate";
    case "activate": return next.phase === "quiesce" && next.fields.desiredCount === 0;
    default: return false;
  }
}

// One receipt file is corrupt when it cannot be parsed, does not match its canonical content, or disagrees with its own
// name: the newest mutation's corrupt file can be quarantined and re-proved from AWS reads, so it gets its own code.
// Chain shape between files stays the ownership proof's, which quarantining cannot fix.
function corruptReceipt(path: string): never {
  throw awsFailure("EVE_AWS_RECEIPT_CORRUPT", `The AWS mutation journal receipt ${path} is truncated, corrupt, or does not match its canonical content.`);
}

async function readAwsReceipts(root: string, intent: AwsIntent) {
  const directory = join(root, "receipts");
  await verifyDirectory(directory, true);
  const files = await readdir(directory, { withFileTypes: true });
  if (files.length > 29_997) unproven("The AWS mutation journal exceeds its bounded sequence.");
  let request: AwsPhaseReceipt | undefined;
  let response: AwsWriteResponse | undefined;
  const results: AwsPhaseReceipt[] = [];
  const tokens = new Set<string>();
  for (const item of files.sort((a, b) => a.name.localeCompare(b.name))) {
    // A dotfile is the residue of an interrupted atomic write, or a receipt the operator quarantined: never evidence.
    if (item.name.startsWith(".")) continue;
    const match = /^(\d{4})-([a-z]+)-(request|response|result)\.json$/u.exec(item.name);
    if (!match || !item.isFile()) unproven("The AWS mutation journal contains an unexpected evidence path.");
    const path = join(directory, item.name);
    const text = await readEvidenceFile(path);
    if (text === undefined) unproven("An AWS mutation journal receipt cannot be read safely.");
    if (match[3] === "response") {
      if (request === undefined || response !== undefined || request.sequence !== Number(match[1]) || request.phase !== match[2]) {
        unproven("An AWS response has no matching contained mutation request.");
      }
      let canonical: string | undefined;
      let stored: AwsWriteResponse | undefined;
      try {
        stored = (JSON.parse(text) as { response: AwsWriteResponse }).response;
        canonical = json(responseEvidence(intent, request, stored));
      } catch {
        canonical = undefined;
      }
      if (canonical === undefined || text !== canonical) corruptReceipt(path);
      response = stored;
      continue;
    }
    let receipt: AwsPhaseReceipt | undefined;
    let normalized: ReturnType<typeof receiptEvidence> | undefined;
    try {
      receipt = JSON.parse(text) as AwsPhaseReceipt;
      normalized = receiptEvidence(intent, receipt);
    } catch {
      normalized = undefined;
    }
    if (normalized === undefined || text !== json(normalized) ||
        normalized.sequence !== Number(match[1]) || normalized.phase !== match[2]) corruptReceipt(path);
    if (normalized.sequence !== results.length + 1) unproven("The AWS mutation journal has unordered evidence.");
    if (match[3] === "request") {
      if (request !== undefined || tokens.has(normalized.requestToken) || !followsAwsReceipt(intent, results.at(-1), receipt!)) {
        unproven("The AWS mutation journal repeats a request or changes the allowed phase order.");
      }
      tokens.add(normalized.requestToken);
      request = receipt;
    } else {
      if (request?.requestToken !== normalized.requestToken || request.phase !== normalized.phase ||
          request.action !== normalized.action || isAwsStackRefusal(request.action, response) ||
          Object.entries(request.fields).some(([key, value]) => JSON.stringify(normalized.fields[key]) !== JSON.stringify(value))) {
        unproven("An AWS mutation result does not prove its exact recorded request.");
      }
      results.push(receipt!);
      request = undefined;
      response = undefined;
    }
  }
  return { receipts: results, pending: request, response };
}

// A stack request that did not land: CloudFormation refused it, or accepted it and then rolled it back, which Eden proves
// live before writing this record.
function notLandedEvidence(intent: AwsIntent, { pending, response }: Awaited<ReturnType<typeof readAwsReceipts>>) {
  if (pending === undefined || (!isAwsStackRefusal(pending.action, response) &&
      pending.action !== "CreateStack" && pending.action !== "UpdateStack")) {
    unproven("The AWS not-landed record has no matching CloudFormation create or update request.");
  }
  return { ...requestIdentity(intent, pending), ...(isAwsStackRefusal(pending.action, response) ? {} : { rolledBack: true }) };
}

function abortEvidence(intent: AwsIntent, { receipts, pending }: Awaited<ReturnType<typeof readAwsReceipts>>) {
  if (receipts.length !== 0 || pending !== undefined) {
    unproven("AWS can only abort a generation with no request.");
  }
  return {
    generationId: intent.generationId, operationNonce: intent.operationNonce, stackName: intent.stackName,
    reason: "no-request",
  };
}

// A first create CloudFormation rolled back ends here: the foundation result records the rollback, the delete result the
// removal of the empty stack under the ownership proof, and nothing else may follow.
function rolledBackEvidence(
  intent: AwsIntent, { receipts, pending }: Awaited<ReturnType<typeof readAwsReceipts>>, retained: readonly AwsNativeIdentity[],
) {
  const [foundation, deletion, ...rest] = receipts;
  if (intent.operation !== "deploy" || intent.stackId !== null || pending !== undefined || rest.length !== 0 ||
      foundation?.phase !== "foundation" || foundation.fields.rolledBackCreate !== true ||
      deletion?.phase !== "delete" || deletion.action !== "DeleteStack" || deletion.fields.rolledBackCreate !== true ||
      deletion.fields.stackId === undefined || foundation.fields.stackId !== deletion.fields.stackId) {
    unproven("The AWS rolled-back record needs exactly a rolled-back create and its proved delete.");
  }
  return {
    generationId: intent.generationId, operationNonce: intent.operationNonce, stackName: intent.stackName,
    reason: "rolled-back-create", stackId: deletion.fields.stackId, deleteToken: deletion.requestToken,
    retained: nativeEvidence(retained),
  };
}

export interface AwsRolledBackCreate {
  readonly intent: AwsIntent; readonly notLanded: AwsPhaseReceipt; readonly retained?: readonly AwsNativeIdentity[];
}

export async function readAwsHistory(layout: AwsStateLayout): Promise<{
  readonly current: Awaited<ReturnType<typeof readAwsCurrent>>;
  readonly generations: readonly AwsGenerationEvidence[];
  /** First creates after the latest generation that CloudFormation refused or rolled back; destroy proves each absent. */
  readonly refusedFoundations: readonly AwsRolledBackCreate[];
  /** Every first create CloudFormation rolled back, whatever followed it: its retained storage is listed until a read shows it gone. */
  readonly rolledBackCreates: readonly AwsRolledBackCreate[];
}> {
  const current = await readAwsCurrent(layout);
  const generations: AwsGenerationEvidence[] = [];
  const abandoned: AwsGenerationEvidence[] = [];
  const entries = await readdir(layout.generationsRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    return unproven("The AWS generation history could not be listed.");
  });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!AWS_GENERATION_ID.test(entry.name) || !entry.isDirectory()) {
      unproven("The AWS history contains an unknown generation path.");
    }
    const root = join(layout.generationsRoot, entry.name);
    await verifyDirectory(root, true);
    const read = async (name: string) => {
      const path = join(root, name);
      const text = await readEvidenceFile(path);
      if (text === undefined && await fileInfo(path) !== undefined) unproven("An AWS history record cannot be read safely.");
      return text;
    };
    const intentText = await read("intent.json");
    const promotionText = await read("promotion.json");
    const tombstoneText = await read("tombstone.json");
    const abortText = await read("abort.json");
    const notLandedText = await read("not-landed.json");
    const rolledBackText = await read("rolled-back.json");
    if (intentText === undefined && promotionText === undefined && tombstoneText === undefined && abortText === undefined &&
        notLandedText === undefined && rolledBackText === undefined) {
      const receipts = join(root, "receipts");
      if (await fileInfo(receipts) !== undefined) {
        await verifyDirectory(receipts, true);
        if ((await readdir(receipts)).length !== 0) unproven("An AWS receipt directory has no intent.");
      }
      continue;
    }
    try {
      const intent = intentEvidence(layout, JSON.parse(intentText ?? "null") as AwsIntent);
      if (intent.generationId !== entry.name || json(intent) !== intentText) throw new Error();
      const promotion = promotionText === undefined ? undefined : promotionEvidence(intent, JSON.parse(promotionText) as AwsPromotion);
      const tombstone = tombstoneText === undefined ? undefined : tombstoneEvidence(intent, JSON.parse(tombstoneText) as AwsTombstone);
      if ((promotion !== undefined && json(promotion) !== promotionText) || (tombstone !== undefined && json(tombstone) !== tombstoneText)) {
        throw new Error();
      }
      const evidence = await readAwsReceipts(root, intent);
      const { pending, receipts, response } = evidence;
      if (notLandedText !== undefined && notLandedText !== json(notLandedEvidence(intent, evidence))) throw new Error();
      const last = evidence.receipts.at(-1);
      // A pending newest request beside the terminal record is what quarantining the newest mutation's corrupt result
      // receipt leaves: reconciliation re-proves the mutation from AWS reads and rewrites the result, after which the
      // strict shape holds again. Every other pending shape means the terminal record does not match the journal.
      const pendingIsNewest = (phase: "activate" | "delete", stackId: string, templateDigest: string) =>
        evidence.pending === undefined || (evidence.pending.phase === phase && evidence.pending.fields.stackId === stackId &&
          (phase === "delete" || evidence.pending.fields.templateDigest === templateDigest));
      if ((promotion !== undefined && (!pendingIsNewest("activate", promotion.deployment.stackId, promotion.templateDigest) ||
              (evidence.pending === undefined &&
                (last?.phase !== "activate" || last.fields.stackId !== promotion.deployment.stackId ||
                  last.fields.templateDigest !== promotion.templateDigest)))) ||
          (tombstone !== undefined && (!pendingIsNewest("delete", intent.stackId!, "") ||
              (evidence.pending === undefined && (last?.phase !== "delete" || last.fields.stackId !== intent.stackId))))) throw new Error();
      if (abortText !== undefined) {
        if (promotion !== undefined || tombstone !== undefined || notLandedText !== undefined || rolledBackText !== undefined ||
            abortText !== json(abortEvidence(intent, evidence))) throw new Error();
        abandoned.push({ intent, receipts });
        continue;
      }
      if (rolledBackText !== undefined) {
        const { retained } = JSON.parse(rolledBackText ?? "null") as { retained: unknown };
        if (!Array.isArray(retained)) throw new Error();
        if (promotion !== undefined || tombstone !== undefined || notLandedText !== undefined ||
            rolledBackText !== json(rolledBackEvidence(intent, evidence, retained as AwsNativeIdentity[]))) throw new Error();
        const deletion = evidence.receipts.at(-1);
        if (deletion === undefined) throw new Error();
        abandoned.push({ intent, receipts, notLanded: deletion, retained: nativeEvidence(retained as AwsNativeIdentity[]) });
        continue;
      }
      if (notLandedText !== undefined && pending !== undefined) {
        if (rolledBackText !== undefined) throw new Error();
        (receipts.length === 0 ? abandoned : generations).push({
          intent, receipts, notLanded: pending, ...(response === undefined ? {} : { response }),
        });
        continue;
      }
      generations.push({ intent, receipts, ...(pending === undefined ? {} : { pending, ...(response === undefined ? {} : { response }) }),
        ...(promotion === undefined ? {} : { promotion }), ...(tombstone === undefined ? {} : { tombstone }) });
    } catch (error: unknown) {
      if (error instanceof EveCliError) throw error;
      unproven("An AWS history generation does not match its contained intent and evidence.");
    }
  }
  const byPredecessor = new Map(generations.map((item) => [item.intent.priorGenerationId, item]));
  const ordered: AwsGenerationEvidence[] = [];
  const instances = new Set<string>();
  const stacks = new Set<string>();
  let previous: AwsGenerationEvidence | undefined;
  for (let next = byPredecessor.get(null); next !== undefined; next = byPredecessor.get(next.intent.generationId)) {
    const { intent } = next;
    if (ordered.length >= generations.length || (previous !== undefined && (previous.pending !== undefined || previous.receipts.length === 0))) {
      unproven("AWS has a cycle or an unproved ancestor in its generation history.");
    }
    if (intent.stackId === null) {
      const id = next.receipts[0]?.fields.stackId;
      if ((previous !== undefined && previous.tombstone === undefined) ||
          instances.has(intent.instance) || (id !== undefined && stacks.has(id))) {
        unproven("A new AWS birth must follow the recorded destroy and use a new instance.");
      }
      instances.add(intent.instance);
      if (id !== undefined) stacks.add(id);
    } else if (previous === undefined || previous.tombstone !== undefined || previous.intent.instance !== intent.instance ||
        intent.stackId !== (previous.intent.stackId ?? previous.receipts.find(({ phase }) => phase === "foundation")?.fields.stackId)) {
      unproven("An AWS generation does not continue its exact recorded stack.");
    }
    ordered.push(next);
    previous = next;
  }
  if (ordered.length !== generations.length || byPredecessor.size !== generations.length) {
    unproven("AWS generation history does not form a single line of recorded attempts.");
  }
  const byId = new Map(ordered.map((item) => [item.intent.generationId, item]));
  for (const { intent } of [...ordered, ...abandoned]) {
    if (intent.stackId !== null) continue;
    const prior = intent.priorGenerationId;
    if ((prior !== null && byId.get(prior)?.tombstone === undefined) ||
        (await readAwsBirth(layout, prior)).record?.identity.instance !== intent.instance) {
      unproven("An AWS founding intent does not match its pinned instance and prior destroy.");
    }
  }
  const pointed = ordered.find(({ intent }) => intent.generationId === current?.generationId);
  if ((await readAwsCurrent(layout))?.pointer !== current?.pointer ||
      (current !== undefined && (pointed?.promotion === undefined || pointed.intent.instance !== previous?.intent.instance))) {
    unproven("AWS CURRENT does not name a proved promotion in this project history.");
  }
  const refusedFoundations = abandoned.flatMap(({ intent, notLanded, retained }) =>
    (notLanded?.phase === "foundation" || notLanded?.fields.rolledBackCreate === true) &&
    (previous === undefined || previous.tombstone !== undefined) &&
    intent.priorGenerationId === (previous?.intent.generationId ?? null)
      ? [{ intent, notLanded, ...(retained === undefined ? {} : { retained }) }] : []);
  // Directory order, which is generation-id order; the listing is a set, not a chronology.
  const rolledBackCreates = abandoned.flatMap((item) => "notLanded" in item && item.notLanded.fields.rolledBackCreate === true
    ? [item as AwsRolledBackCreate] : []);
  return { current, generations: ordered.reverse(), refusedFoundations, rolledBackCreates };
}

export async function openAwsJournal(layout: AwsStateLayout, input: AwsIntent, mode: "start" | "recover") {
  const intent = intentEvidence(layout, input);
  const root = join(layout.generationsRoot, intent.generationId);
  const receipts = join(root, "receipts");
  await verifyAwsLayout(layout);
  await verifyDirectory(root, mode === "recover");
  await verifyDirectory(receipts, mode === "recover");
  if (mode === "start") {
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await mkdir(receipts, { mode: 0o700 });
    } catch {
      unproven("The AWS receipt directory could not be created exclusively.");
    }
  }
  const generation = eveGenerationStateWriter(layout, root);
  const journal = eveGenerationStateWriter(layout, receipts);
  const verify = async () => {
    await verifyAwsLayout(layout);
    await verifyDirectory(root, true);
    await verifyDirectory(receipts, true);
  };
  const write = async (writer: typeof generation, filename: string, content: object) => {
    await verify();
    try {
      await writer.writeEvidence(filename, json(content));
    } catch {
      unproven("The AWS evidence file could not be written exclusively.");
    }
  };
  if (mode === "start") await write(generation, "intent.json", intent);
  else if (await readEvidenceFile(join(root, "intent.json")) !== json(intent)) unproven("The AWS intent does not match the contained journal.");

  const requirePointer = async (expectedPointer: string | undefined) => {
    const current = await readAwsCurrent(layout);
    if (current?.pointer !== expectedPointer) {
      unproven("AWS CURRENT no longer names the expected prior generation.");
    }
  };
  const writeTerminal = async (filename: string, evidence: object) => {
    await verify();
    if (mode === "recover" && await readEvidenceFile(join(root, filename)) === json(evidence)) return;
    await write(generation, filename, evidence);
  };
  return {
    root,
    async writeResponse(receipt: AwsPhaseReceipt, response: AwsWriteResponse): Promise<void> {
      const content = receiptEvidence(intent, receipt);
      const stem = `${String(content.sequence).padStart(4, "0")}-${content.phase}`;
      await verify();
      if (await readEvidenceFile(join(receipts, `${stem}-request.json`)) !== json(content)) {
        unproven("The AWS response has no matching contained mutation request.");
      }
      await write(journal, `${stem}-response.json`, responseEvidence(intent, receipt, response));
    },
    async markNotLanded(expectedPointer: string | undefined): Promise<void> {
      await requirePointer(expectedPointer);
      await writeTerminal("not-landed.json", notLandedEvidence(intent, await readAwsReceipts(root, intent)));
    },
    async abort(expectedPointer: string | undefined): Promise<void> {
      await requirePointer(expectedPointer);
      await writeTerminal("abort.json", abortEvidence(intent, await readAwsReceipts(root, intent)));
    },
    async rolledBack(expectedPointer: string | undefined, retained: readonly AwsNativeIdentity[]): Promise<void> {
      await requirePointer(expectedPointer);
      await writeTerminal("rolled-back.json", rolledBackEvidence(intent, await readAwsReceipts(root, intent), retained));
    },
    async writeReceipt(stage: "request" | "result", receipt: AwsPhaseReceipt): Promise<void> {
      if (stage !== "request" && stage !== "result") unproven("The AWS receipt stage is invalid.");
      const content = receiptEvidence(intent, receipt);
      const stem = `${String(content.sequence).padStart(4, "0")}-${content.phase}`;
      if (stage === "result") {
        await verify();
        try {
          const raw = await readEvidenceFile(join(receipts, `${stem}-request.json`));
          const request = JSON.parse(raw ?? "null") as typeof content | null;
          if (request?.target !== "aws" || request.generationId !== content.generationId ||
              request.operationNonce !== content.operationNonce || request.requestToken !== content.requestToken ||
              request.action !== content.action || request.sequence !== content.sequence || request.phase !== content.phase ||
              Object.entries(request.fields).some(([key, value]) => JSON.stringify(content.fields[key]) !== JSON.stringify(value))) throw new Error();
        } catch {
          unproven("The AWS result has no matching contained mutation request.");
        }
      }
      await write(journal, `${stem}-${stage}.json`, content);
    },
    // Whether this command's own promotion record is present: false when none or another is, undefined when unreadable.
    async promotionRecorded(promotion: AwsPromotion): Promise<boolean | undefined> {
      const path = join(root, "promotion.json");
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : undefined);
      if (info === null) return false;
      const text = info?.isFile() === true ? await readEvidenceFile(path) : undefined;
      return text === undefined ? undefined : text === json(promotionEvidence(intent, promotion));
    },
    async promote(promotion: AwsPromotion, expectedPointer: string | undefined): Promise<string> {
      await requirePointer(expectedPointer);
      await writeTerminal("promotion.json", promotionEvidence(intent, promotion));
      await requirePointer(expectedPointer);
      return generation.promote();
    },
    async tombstone(tombstone: AwsTombstone, expectedPointer: string | undefined): Promise<void> {
      await requirePointer(expectedPointer);
      await writeTerminal("tombstone.json", tombstoneEvidence(intent, tombstone));
      await requirePointer(expectedPointer);
      if (await eveTargetStateWriter(layout).clear(expectedPointer, expectedPointer !== undefined) !== "ok") {
        throw new EveCliError({
          code: "EVE_DESTROY_POINTER_UNCLEARED", message: "AWS CURRENT was not cleared after the verified destroy.", source: "aws",
          remediation: "Keep the AWS tombstone and inspect the exact CURRENT before retrying destroy with the same selectors.",
        });
      }
    },
  };
}

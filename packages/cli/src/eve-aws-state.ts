import { mkdir, lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { awsPartition, isAwsHostname, parseAwsConfig, type AwsConfig } from "./eve-aws-config.js";
import {
  AWS_DIGEST, AWS_GENERATION_ID, AWS_PROJECT_ID, AWS_UUID, assertAwsSelector, awsFailure, awsIdentityTags,
  awsProjectId, awsResourceNames, type AwsDeployment, type AwsSelector, type AwsTargetIdentity,
} from "./eve-aws-contract.js";
import { validateAwsSecretKeys } from "./eve-aws-template.js";
import { EveCliError } from "./eve.js";
import {
  acquireEveTargetLock, eveGenerationStateWriter, eveTargetFoldersLocal, eveTargetStateWriter, readEvidenceFile,
  readEveTargetPointer, releaseEveTargetLock, type EveTargetLock, type EveTargetStateLayout,
} from "./eve-target-state.js";

interface AwsStateLayout extends EveTargetStateLayout {
  readonly selector: AwsSelector;
}

interface AwsStackScope {
  readonly account: string;
  readonly region: string;
  readonly cfnRoleArn: string | null;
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
}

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

type AwsReceiptFields = {
  readonly stackId?: string;
  readonly templateDigest?: string;
  readonly desiredCount?: 0 | 1;
  readonly repositoryArn?: string;
  readonly imageTag?: string;
  readonly imageDigest?: string;
  readonly imageConfigDigest?: string;
  readonly layerDigest?: string;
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
  readonly resources?: readonly AwsNativeIdentity[];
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
        remediation: "Inspect the exact AWS target lock, stack and receipts before retrying. Do not steal the reservation.",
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

function intentEvidence(layout: AwsStateLayout, value: AwsIntent): AwsIntent {
  const { generationId, priorGenerationId, operationNonce, scope, network, stackName, stackId, templateDigest } = value;
  const { environment, name, projectRoot } = layout.selector;
  awsIdentityTags(value);
  if (value.target !== "aws" || value.schemaVersion !== 1 || value.projectId !== awsProjectId(projectRoot) ||
      value.environment !== environment || value.name !== name || !matches(generationId, AWS_GENERATION_ID) ||
      (priorGenerationId !== null && (!matches(priorGenerationId, AWS_GENERATION_ID) || priorGenerationId === generationId)) ||
      !matches(operationNonce, AWS_UUID) || !matches(templateDigest, AWS_PROJECT_ID) ||
      stackName !== awsResourceNames(layout.selector).stack ||
      (stackId !== null && !stackIdMatches(scope, stackName, stackId))) {
    unproven("The AWS intent does not match this project, selector and exact stack generation.");
  }
  const config = parseAwsConfig(JSON.stringify({
    account: scope.account, region: scope.region, cfnRoleArn: scope.cfnRoleArn === null ? undefined : scope.cfnRoleArn,
    vpc: network.vpc, subnets: network.subnets, hostname: network.hostname,
    certificateArn: network.certificateArn, dbSecurityGroup: network.dbSecurityGroup,
  }));
  const evidence = {
    schemaVersion: 1 as const, target: "aws" as const,
    generationId, priorGenerationId, operationNonce, stackName, stackId, templateDigest,
    projectId: value.projectId, environment, name, instance: value.instance,
    scope: { account: config.account, region: config.region, cfnRoleArn: config.cfnRoleArn ?? null },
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
  if (value.operation !== "deploy" || (stackId === null && priorGenerationId !== null) ||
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
  return resources.map(({ logicalId, kind, id, parentId, birth }) => {
    if (!matches(logicalId, /^[A-Za-z][A-Za-z0-9]{0,254}$/u) || !matches(kind, /^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/u) ||
        (!matches(id, ARN) && !matches(id, NATIVE_ID) && !(kind === "AWS::IAM::RolePolicy" && ROLE_POLICY_ID.test(id))) ||
        (parentId !== undefined && !matches(parentId, ARN) && !matches(parentId, NATIVE_ID))) {
      unproven("An AWS inventory entry does not identify an exact native resource and parent.");
    }
    if (birth !== undefined && ("roleId" in birth
        ? !matches(birth.roleId, /^AROA[A-Z0-9]{12,32}$/u)
        : !matches(birth.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u))) {
      unproven("An AWS inventory entry has an invalid birth identity.");
    }
    return {
      logicalId, kind, id,
      ...(parentId === undefined ? {} : { parentId }),
      ...(birth === undefined ? {} : { birth: "roleId" in birth ? { roleId: birth.roleId } : { createdAt: birth.createdAt } }),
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
  for (const key of ["firstByte", "lastByte", "exitCode", "desiredCount"] as const) {
    const value = fields[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0 || (key === "desiredCount" && value !== 0 && value !== 1)) {
      unproven("An AWS phase receipt has an invalid count, offset or exit code.");
    }
    exact[key] = value;
  }
  if (fields.stackId !== undefined) {
    if (!stackIdMatches(intent.scope, intent.stackName, fields.stackId) ||
        (intent.stackId !== null && fields.stackId !== intent.stackId)) unproven("An AWS phase receipt names another stack.");
    exact.stackId = fields.stackId;
  }
  if (fields.resources !== undefined) exact.resources = nativeEvidence(fields.resources);
  if (Object.keys(exact).length === 0) unproven("The AWS phase receipt contains no expected or observed identity.");
  return exact;
}

function receiptEvidence(intent: AwsIntent, receipt: AwsPhaseReceipt) {
  const { phase, action, sequence, requestToken, fields } = receipt;
  const actions: readonly string[] | undefined = Object.hasOwn(MUTATIONS, phase) ? MUTATIONS[phase] : undefined;
  if (!actions?.includes(action) || !Number.isInteger(sequence) || sequence < 1 || sequence > 9999 ||
      !matches(requestToken, AWS_UUID) || requestToken === intent.operationNonce) {
    unproven("The AWS phase receipt needs a known mutation, sequence and exact request token.");
  }
  return {
    schemaVersion: 1, target: "aws", generationId: intent.generationId, operationNonce: intent.operationNonce,
    phase, action, sequence, requestToken, fields: receiptFields(intent, fields),
  };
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
    if (current?.pointer !== expectedPointer || (current?.generationId ?? null) !== intent.priorGenerationId) {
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
              request.action !== content.action || request.sequence !== content.sequence || request.phase !== content.phase) throw new Error();
        } catch {
          unproven("The AWS result has no matching contained mutation request.");
        }
      }
      await write(journal, `${stem}-${stage}.json`, content);
    },
    async promote(promotion: AwsPromotion, expectedPointer: string | undefined): Promise<string> {
      await requirePointer(expectedPointer);
      await writeTerminal("promotion.json", promotionEvidence(intent, promotion));
      await requirePointer(expectedPointer);
      return generation.promote();
    },
    async tombstone(tombstone: AwsTombstone, expectedPointer: string | undefined): Promise<void> {
      if (intent.operation !== "destroy") unproven("Only an AWS destroy generation can write a tombstone.");
      await requirePointer(expectedPointer);
      await writeTerminal("tombstone.json", {
        stackId: intent.stackId, deleted: nativeEvidence(tombstone.deleted), retained: nativeEvidence(tombstone.retained),
      });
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

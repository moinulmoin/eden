import { awsCanonical, type AwsData, type AwsEvidenceCheck, type AwsRead, ownership } from "./eve-aws-api.js";
import type { AwsConfig } from "./eve-aws-config.js";
import { awsFailure, awsStackName, awsTags, type AwsHarnessOptions, type AwsSelector } from "./eve-aws-contract.js";
import { awsBusy } from "./eve-aws-mutation.js";
import { type AwsNative, type AwsTaskResolver, inspectAwsNative } from "./eve-aws-live.js";
import { readAwsImages } from "./eve-aws-registry.js";
import { proveStackOwner, readAwsCommitEvents, readAwsStack, sameTags } from "./eve-aws-stack.js";
import { awsLayout, type AwsGenerationEvidence, type AwsIntent, type AwsPhaseReceipt, pinAwsBirth, readAwsHistory } from "./eve-aws-state.js";
import type { AwsStackInput } from "./eve-aws-template.js";

export type AwsHistory = Awaited<ReturnType<typeof readAwsHistory>>;
export type AwsKnownImages = Map<string, { readonly digest: string; readonly configDigest: string }>;

export interface AwsKnownRelease {
  readonly generationId: string;
  readonly imageDigest: string;
}

export function awsScopeAndNetwork(config: AwsConfig): Pick<AwsIntent, "scope" | "network"> {
  const { account, region, vpc, subnets, hostname, certificateArn, dbSecurityGroup } = config;
  return {
    scope: { account, region },
    network: { vpc, subnets, hostname, certificateArn, ...(dbSecurityGroup === undefined ? {} : { dbSecurityGroup }) },
  };
}

export function requireAwsConfig({ scope, network }: Pick<AwsIntent, "scope" | "network">, intent: AwsIntent): void {
  if (awsCanonical(scope) !== awsCanonical(intent.scope)) {
    throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "AWS account and region must match the recorded stack scope.");
  }
  if (awsCanonical(network) !== awsCanonical(intent.network)) {
    throw awsFailure("EVE_AWS_CONFIG_INVALID", "The AWS config does not match the network, certificate and hostname the recorded deployment pins.");
  }
}

export function awsNeedsRecovery({ current, generations: [tip] }: AwsHistory): boolean {
  return tip !== undefined && (tip.tombstone !== undefined
    ? current !== undefined : current?.generationId !== tip.intent.generationId);
}

export function awsBirthHistory(history: AwsHistory): readonly AwsGenerationEvidence[] {
  const instance = history.generations[0]?.intent.instance;
  return history.generations.filter(({ intent }) => intent.instance === instance);
}

export function awsKnownImages(history: readonly AwsGenerationEvidence[]): AwsKnownImages {
  const known: AwsKnownImages = new Map();
  for (const { intent, receipts } of [...history].reverse()) {
    for (const { action, fields: { imageTag, imageDigest, imageConfigDigest } } of receipts) {
      if (action !== "PutImage") continue;
      if (imageTag === undefined || imageDigest === undefined || imageConfigDigest === undefined) ownership("An AWS image receipt lacks an exact tag, digest or config.");
      if (intent.operation !== "deploy" || imageTag !== intent.generationId || imageConfigDigest !== intent.candidate.imageId || known.has(imageTag)) {
        ownership("An AWS publication does not match its exact candidate image or repeats a tag.");
      }
      known.set(imageTag, { digest: imageDigest, configDigest: imageConfigDigest });
    }
  }
  return known;
}

export function awsLatestVersion(history: readonly AwsGenerationEvidence[]): string | undefined {
  for (const { receipts } of history) {
    const version = receipts.find(({ action }) => action === "PutSecretValue");
    if (version !== undefined) return version.fields.secretVersion;
  }
  return undefined;
}

export function requireAwsVersions(native: AwsNative, history: readonly AwsGenerationEvidence[], latest: string | undefined): void {
  const known = new Set<string>();
  for (const { intent, receipts } of history) {
    for (const { action, requestToken, fields } of receipts) {
      if (action !== "PutSecretValue") continue;
      if (intent.operation !== "deploy" || fields.secretArn !== native.secret.resource.id ||
          fields.secretVersion !== intent.secretVersion || requestToken !== intent.secretVersion || known.has(intent.secretVersion)) {
        ownership("An AWS secret receipt does not match its exact ARN and version.");
      }
      known.add(intent.secretVersion);
    }
  }
  if (latest !== undefined) known.add(latest);
  // The live version inventory only corroborates the receipts: every current and previous version must be one the
  // journal wrote. A foreign version means the secret was written outside Eden.
  const unexpected = [...native.secret.versions.entries()].filter(([id, labels]) => labels.length !== 0 && !known.has(id));
  if (native.secret.current !== latest && native.secret.current !== undefined && !known.has(native.secret.current)) unexpected.push([native.secret.current, ["AWSCURRENT"]]);
  if (unexpected.length !== 0) ownership("The exact runtime secret has a foreign or unconfirmed current or previous version.");
}

export function awsTaskResolver(
  history: readonly AwsGenerationEvidence[], candidate?: AwsKnownRelease, jobs: ReadonlyMap<string, string> = new Map(),
): AwsTaskResolver {
  const releases = new Map<string, { release: string; imageDigest: string }>();
  const exactJobs = new Map<string, { release: string; receipt: AwsPhaseReceipt }>();
  for (const { intent, receipts } of history) {
    const imageDigest = receipts.find(({ action }) => action === "PutImage")?.fields.imageDigest;
    const definition = receipts.find(({ phase }) => phase === "candidate")?.fields.resources?.find(({ logicalId }) => logicalId === "ServiceDefinition")?.id;
    if (imageDigest !== undefined && definition !== undefined) releases.set(definition, { imageDigest, release: intent.generationId });
    for (const receipt of receipts) {
      if (receipt.action === "RunTask" && receipt.fields.taskArn !== undefined) {
        exactJobs.set(receipt.fields.taskArn, { release: intent.generationId, receipt });
      }
    }
  }
  return (task: AwsData, definitions) => {
    if (typeof task.taskDefinitionArn === "string") {
      const release = releases.get(task.taskDefinitionArn);
      if (release !== undefined) return { ...release, definition: task.taskDefinitionArn, role: "service" };
    }
    const match = typeof task.taskArn === "string" ? exactJobs.get(task.taskArn) : undefined;
    const job = match?.receipt;
    if (match !== undefined && job !== undefined && job.phase === "migration" &&
        job.fields.taskDefinitionArn === task.taskDefinitionArn && job.fields.taskDefinitionArn !== undefined &&
        job.fields.startedBy === job.requestToken && job.fields.imageDigest !== undefined) {
      return { definition: job.fields.taskDefinitionArn, imageDigest: job.fields.imageDigest, release: match.release, role: job.phase, token: job.requestToken };
    }
    if (candidate !== undefined) {
      for (const [logicalId, role] of [
        ["ServiceDefinition", "service"], ["MigrationDefinition", "migration"],
      ] as const) {
        const definition = definitions[logicalId];
        const token = role === "service" ? undefined : jobs.get(role);
        if (definition !== undefined && task.taskDefinitionArn === definition &&
            (role === "service" || (token !== undefined && task.startedBy === token))) {
          return { imageDigest: candidate.imageDigest, release: candidate.generationId, definition, role, ...(token === undefined ? {} : { token }) };
        }
      }
    }
    return undefined;
  };
}

// CloudFormation's own live inventory compared against what the journal recorded, field for field.
export function sameMembers(before: readonly { logicalId: string; kind: string; id: string; parentId?: string }[], after: readonly { logicalId: string; kind: string; id: string; parentId?: string }[]): boolean {
  const strip = (list: readonly { logicalId: string; kind: string; id: string; parentId?: string }[]) =>
    list.map(({ logicalId, kind, id, parentId }) => ({ logicalId, kind, id, ...(parentId === undefined ? {} : { parentId }) }));
  return awsCanonical(strip(before)) === awsCanonical(strip(after));
}

export interface AwsTargetInspection {
  readonly layout: ReturnType<typeof awsLayout>;
  readonly input: AwsStackInput;
  readonly history: AwsHistory;
  readonly pins: Pick<AwsIntent, "scope" | "network">;
  readonly active?: {
    readonly native: AwsNative;
    readonly chain: readonly AwsGenerationEvidence[];
    readonly taskArns: readonly string[];
  };
}

export async function readAwsTarget(
  config: AwsConfig, selector: AwsSelector, harness: AwsHarnessOptions,
): Promise<AwsTargetInspection> {
  const layout = awsLayout(selector);
  const pins = awsScopeAndNetwork(config);
  const history = await readAwsHistory(layout);
  for (const { intent } of awsBirthHistory(history)) requireAwsConfig(pins, intent);
  const input: AwsStackInput = { ...harness, config, identity: await pinAwsBirth(layout, history) };
  return { layout, input, history, pins };
}

type StackReceipt = Extract<AwsPhaseReceipt, { phase: "foundation" | "quiesce" | "candidate" | "activate" }>;

export function isAwsStackReceipt(receipt: AwsPhaseReceipt): receipt is StackReceipt {
  return receipt.action === "CreateStack" || receipt.action === "UpdateStack";
}

export function lastAwsStackReceipt(receipts: readonly AwsPhaseReceipt[]): StackReceipt | undefined {
  return receipts.filter(isAwsStackReceipt).at(-1);
}

export async function inspectAwsLive(
  target: AwsTargetInspection, read: AwsRead, chain: readonly AwsGenerationEvidence[], change: StackReceipt,
  expectedMembers: Readonly<AwsNative["resources"]> | undefined, taskArns: readonly string[], checking?: AwsEvidenceCheck,
  refusedToken?: string, agedOut?: ReadonlySet<string>,
): Promise<NonNullable<AwsTargetInspection["active"]>> {
  const { input } = target;
  const { config, identity } = input;
  const tip = chain[0]!;
  const { intent, promotion } = tip;
  const { stackId, templateDigest, desiredCount } = change.fields;
  checking?.("DescribeStacks (exact name and UUID)", intent.stackName, stackId, change.requestToken);
  const byName = await readAwsStack(read, config, identity, intent.stackName);
  const id = stackId ?? byName?.id;
  if (id === undefined || id !== byName?.id || templateDigest === undefined ||
      (intent.stackId !== null && id !== intent.stackId) || desiredCount !== (change.phase === "activate" ? 1 : 0)) {
    ownership("The AWS stack name and phase do not match the recorded request.");
  }
  checking?.("DescribeStacks (UUID, status, desired count and nonce)", id, intent.operationNonce);
  const stack = await readAwsStack(read, config, identity, id);
  if (stack !== undefined && stack.nonce !== intent.operationNonce) throw awsBusy();
  const status = change.phase === "foundation" ? "CREATE_COMPLETE" : "UPDATE_COMPLETE";
  // After a rolled-back later update CloudFormation keeps UPDATE_ROLLBACK_COMPLETE on the stack that this committed phase
  // describes, a first create included; its own lifecycle events and parameters are the previous state the rollback
  // returned to.
  const settled = stack?.status === status || (stack?.status === "UPDATE_ROLLBACK_COMPLETE" && tip.pending !== change);
  if (!settled || stack?.desired !== desiredCount) ownership("The exact stack has not committed the recorded phase.");
  proveStackOwner(stack, input);
  if (refusedToken !== undefined) {
    proveStackOwner(byName, input);
    if (awsCanonical(byName) !== awsCanonical(stack)) ownership("The two AWS stack reads disagree after the recorded refusal.");
  }
  checking?.("DescribeStackEvents", id, change.requestToken, refusedToken);
  if (!await readAwsCommitEvents(read, id, change.requestToken, status, refusedToken)) {
    ownership("The exact stack lacks the recorded lifecycle events and request token.");
  }
  const native = await inspectAwsNative(input, stack, templateDigest, read, awsTaskResolver(chain), taskArns, agedOut);
  checking?.("ListStackResources (exact member inventory)", id);
  if (expectedMembers !== undefined) {
    const members = expectedMembers.filter(({ kind }) => kind !== "AWS::ECS::Task");
    if (tip.pending === change && change.phase === "candidate") {
      // The candidate's own update may have landed without its result receipt: the members that update replaces are
      // still unproven, so only the members it cannot replace tie the live inventory to the journal.
      const mutable = new Set(["Service", "ServiceDefinition", "MigrationDefinition"]);
      const fixed = <T extends { logicalId: string }>(list: readonly T[]): T[] => list.filter(({ logicalId }) => !mutable.has(logicalId));
      if (!sameMembers(fixed(members), fixed(native.resources))) ownership("The live stack has a different native resource inventory than the journal recorded.");
    } else if (!sameMembers(members, native.resources)) ownership("The live stack has a different native resource inventory than the journal recorded.");
  }
  if (promotion !== undefined) {
    if (!sameMembers(promotion.resources, native.resources)) ownership("The live AWS members do not agree with the contained promotion.");
    if (change.phase !== "activate" || promotion.deployment.stackId !== id || promotion.templateDigest !== templateDigest ||
        promotion.secretArn !== native.secret.resource.id || promotion.deployment.taskDefinitionArn !== native.ecs.definitions.ServiceDefinition) {
      ownership("The live AWS members do not agree with the contained promotion.");
    }
  }
  return { native, chain, taskArns: taskArns.filter((arn) => !native.expiredTasks.includes(arn)) };
}

export async function inspectAwsTarget(read: AwsRead, target: AwsTargetInspection): Promise<AwsTargetInspection> {
  const { input, history } = target;
  const { config, identity } = input;
  if (awsNeedsRecovery(history)) ownership("The interrupted AWS tip must be reconciled under the target lock.");
  const tip = history.generations[0];
  if (tip?.promotion === undefined) {
    const existing = await readAwsStack(read, config, identity, awsStackName(identity));
    if (existing !== undefined) {
      if (existing.status === "ROLLBACK_COMPLETE" && sameTags(existing.tags, awsTags(identity, "stack", undefined, input.harnessTags))) {
        ownership("The AWS stack name holds a rolled-back first create without a recorded request.");
      }
      ownership("The AWS stack name already exists without a contained matching deployment.");
    }
    if (tip?.tombstone !== undefined) {
      const exact = await readAwsStack(read, config, identity, tip.intent.stackId!);
      if (exact !== undefined) {
        proveStackOwner(exact, { ...input, identity: tip.intent });
        if (exact.status !== "DELETE_COMPLETE" || exact.nonce !== tip.intent.operationNonce) ownership("The exact previous AWS stack is not proved deleted.");
      }
    }
    return target;
  }
  const change = lastAwsStackReceipt(tip.receipts);
  if (change?.phase !== "activate" || change.fields.resources === undefined) ownership("The AWS promotion has no exact activation receipt.");
  const active = await inspectAwsLive(target, read, awsBirthHistory(history), change, change.fields.resources, []);
  requireAwsVersions(active.native, active.chain, awsLatestVersion(active.chain));
  const known = awsKnownImages(active.chain);
  await readAwsImages(read, active.native.repository, known);
  if (known.get(tip.intent.generationId)?.digest !== tip.promotion.deployment.imageDigest) ownership("The AWS promotion has no exact image publication.");
  return { ...target, active };
}

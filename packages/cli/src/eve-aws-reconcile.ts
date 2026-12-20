import { type AwsApi, type AwsClock, type AwsEvidenceCheck, type AwsRead, awsCanonical, beforeDeadline, isAwsStackRefusal, ownership } from "./eve-aws-api.js";
import { awsResourceNames } from "./eve-aws-contract.js";
import {
  type AwsTargetInspection, awsBirthHistory, awsKnownImages, awsLatestVersion,
  awsNeedsRecovery, inspectAwsLive, isAwsStackReceipt, lastAwsStackReceipt, readAwsTarget, requireAwsVersions,
} from "./eve-aws-inspect.js";
import { AWS_JOB_OBSERVATION_MS, readAwsJobExit } from "./eve-aws-jobs.js";
import { awsTaskReceipt, isAwsDrained } from "./eve-aws-live.js";
import { type AwsJournal, awsBusy, awsIndeterminate, awsMutations } from "./eve-aws-mutation.js";
import { proveAwsRegistryWrite, readAwsImages } from "./eve-aws-registry.js";
import {
  awsArn, awsRollbackProof, awsStackOutcome, awsUnprovedDiagnostics, proveStackOwner, readAwsCommitEvents, readAwsRequestEvents,
  readAwsRetainedMembers, readAwsStack, type AwsStack,
} from "./eve-aws-stack.js";
import {
  type AwsGenerationEvidence, type AwsIntent, type AwsNativeIdentity, type AwsPhaseReceipt, type AwsTombstone,
  openAwsJournal, readAwsHistory,
} from "./eve-aws-state.js";
import type { AwsStackInput } from "./eve-aws-template.js";
import { EveCliError } from "./eve.js";

export function awsDeletionInventory(resources: readonly AwsNativeIdentity[], chain: readonly AwsGenerationEvidence[]): AwsTombstone {
  const isRetained = ({ kind }: AwsNativeIdentity) =>
    kind === "AWS::EFS::FileSystem" || kind === "AWS::Logs::LogGroup" || kind === "AWS::ECS::TaskDefinition" || kind === "AWS::ECS::Task";
  const retained = new Map<string, AwsNativeIdentity>();
  for (const entry of [
    ...chain.flatMap(({ receipts }) => receipts.find(({ phase }) => phase === "candidate")?.fields.resources?.filter(
      ({ kind }) => kind === "AWS::ECS::TaskDefinition") ?? []),
    ...resources.filter(isRetained),
  ]) retained.set(entry.id, entry);
  return { retained: [...retained.values()], deleted: resources.filter((resource) => !isRetained(resource)) };
}

export function awsRecordedDeletion(
  tip: AwsGenerationEvidence, chain: readonly AwsGenerationEvidence[], deletion: AwsPhaseReceipt,
): AwsTombstone {
  const { intent, receipts } = tip;
  const quiesce = receipts.find(({ phase }) => phase === "quiesce");
  const { fields } = deletion;
  if (deletion.phase !== "delete" || intent.operation !== "destroy" || fields.stackId !== intent.stackId ||
      fields.desiredCount !== 0 || fields.resources === undefined || quiesce?.fields.resources === undefined ||
      fields.templateDigest !== quiesce.fields.templateDigest || fields.resources.length !== quiesce.fields.resources.length) {
    ownership("The DeleteStack request does not match the recorded drained stack.");
  }
  if (!sameRecordedMembers(quiesce.fields.resources, fields.resources)) {
    ownership("The DeleteStack request inventory does not match the recorded drained stack.");
  }
  const tombstone = awsDeletionInventory(fields.resources, chain);
  if (tip.tombstone !== undefined && awsCanonical({ deleted: tip.tombstone.deleted, retained: tip.tombstone.retained }) !== awsCanonical(tombstone)) {
    ownership("The contained AWS tombstone does not agree with the proved delete inventory.");
  }
  return tombstone;
}

function sameRecordedMembers(before: readonly AwsNativeIdentity[], after: readonly AwsNativeIdentity[]): boolean {
  const strip = (list: readonly AwsNativeIdentity[]) =>
    list.map(({ logicalId, kind, id, parentId }) => ({ logicalId, kind, id, ...(parentId === undefined ? {} : { parentId }) }));
  return awsCanonical(strip(before)) === awsCanonical(strip(after));
}

// CloudFormation's DELETE_COMPLETE on the exact stack is the authoritative deletion proof: the service only reports it
// after every resource handler confirmed its deletion, and Retain members are recorded in the tombstone, not claimed gone.
export async function proveAwsDeleted(
  read: AwsRead, input: AwsStackInput, intent: AwsIntent, token: string, tombstone: AwsTombstone, checking?: AwsEvidenceCheck,
): Promise<boolean> {
  void tombstone;
  const { stackId, stackName, operationNonce } = intent;
  if (stackId === null) ownership("The AWS destroy record has no exact stack UUID.");
  const { config } = input;
  checking?.("DescribeStacks (deletion status and nonce)", stackId, operationNonce, token);
  const exact = await readAwsStack(read, config, intent, stackId);
  if (exact !== undefined) {
    proveStackOwner(exact, { ...input, identity: intent });
    if (exact.nonce !== operationNonce) throw awsBusy();
    if (exact.status !== "DELETE_COMPLETE") return false;
  }
  checking?.("DescribeStackEvents (DELETE_COMPLETE)", stackId, token);
  if (!await readAwsCommitEvents(read, stackId, token, "DELETE_COMPLETE")) return false;
  checking?.("DescribeStacks (name absence)", stackName, stackId);
  if (await readAwsStack(read, config, intent, stackName) !== undefined) {
    ownership("The AWS stack name has been reused. It cannot be treated as the recorded deleted stack.");
  }
  return true;
}

type AwsLiveRecovery = { readonly active: NonNullable<AwsTargetInspection["active"]>; readonly result?: AwsPhaseReceipt };

type AwsRecovery =
  | { readonly abort: true }
  | { readonly rolledBackCreate: { readonly stack: AwsStack; readonly request?: AwsPhaseReceipt } }
  | { readonly rolledBackDelete: AwsPhaseReceipt | undefined; readonly retained: readonly AwsNativeIdentity[] }
  | { readonly notLanded: true; readonly active?: AwsLiveRecovery["active"] }
  | { readonly tombstone: AwsTombstone; readonly result?: AwsPhaseReceipt }
  | AwsLiveRecovery;

// A refused first create never landed: CloudFormation rejects CreateStack before provisioning when the name is taken,
// and a partial create rolls back under the same token instead of refusing. The name's absence is the whole proof.
export async function proveAwsRefusedFoundation(
  read: AwsRead, input: AwsStackInput, intent: AwsIntent, request: AwsPhaseReceipt, checking?: AwsEvidenceCheck, held?: string,
): Promise<void> {
  void held;
  const { config, identity } = input;
  checking?.("DescribeStacks (refused first create)", intent.stackName, request.requestToken);
  if (await readAwsStack(read, config, identity, intent.stackName) !== undefined) {
    ownership("An AWS stack exists after the recorded CreateStack refusal.");
  }
}

// A first create CloudFormation rolled back (ROLLBACK_COMPLETE) ends under the ownership proof: the create result records
// the rollback, a journaled DeleteStack removes the empty stack, and nothing of the generation stays.
export async function deleteAwsRolledBackCreate(
  api: AwsApi, clock: AwsClock, input: AwsStackInput, journal: AwsJournal, intent: AwsIntent, stack: AwsStack,
  request: AwsPhaseReceipt | undefined,
): Promise<readonly AwsNativeIdentity[]> {
  if (request !== undefined) {
    await journal.writeReceipt("result", {
      phase: "foundation", action: "CreateStack", sequence: request.sequence, requestToken: request.requestToken,
      fields: { ...request.fields, stackId: stack.id, rolledBackCreate: true },
    });
  }
  await awsMutations(api, clock, journal, intent, request?.sequence ?? 1)({
    phase: "delete", action: "DeleteStack", timeout: 15 * 60_000, fields: { stackId: stack.id, rolledBackCreate: true },
    guard: async () => {
      const live = await readAwsStack(api.read, input.config, input.identity, stack.id);
      if (live === undefined || live.id !== stack.id || live.status !== "ROLLBACK_COMPLETE") {
        ownership("The rolled-back first create is no longer the exact recorded stack.");
      }
      proveStackOwner(live, input);
    },
    send: (request) => api.write("DeleteStack", {
      StackName: stack.id, ClientRequestToken: request,
    }),
    observe: async (_reply, request) => {
      // Only the exact stack's own DELETE_COMPLETE record with this request's delete events proves the delete; a name
      // that is merely absent does not.
      const live = await readAwsStack(api.read, input.config, input.identity, stack.id);
      if (live === undefined || live.status !== "DELETE_COMPLETE" ||
          !await readAwsCommitEvents(api.read, stack.id, request, "DELETE_COMPLETE")) return undefined;
      if (await readAwsStack(api.read, input.config, input.identity, intent.stackName) !== undefined) {
        ownership("The AWS stack name has been reused by another stack.");
      }
      return { result: true };
    },
  });
  return readAwsRetainedMembers(api.read, stack.id);
}

async function proveAwsRecovery(
  api: AwsApi, clock: AwsClock, target: AwsTargetInspection, tip: AwsGenerationEvidence, checking: AwsEvidenceCheck,
): Promise<AwsRecovery> {
  const read = api.read;
  const { input } = target;
  const { config, identity } = input;
  const { intent, pending, receipts } = tip;
  const chain = awsBirthHistory(target.history);
  if (pending === undefined && receipts.length === 0) return { abort: true };
  const first = receipts[0] ?? pending;
  if (first?.phase !== (intent.stackId === null ? "foundation" : "quiesce") ||
      first.fields.templateDigest !== intent.templateDigest || first.fields.desiredCount !== 0) {
    ownership("The first AWS request does not match the exact intent.");
  }
  if (pending !== undefined && isAwsStackRefusal(pending.action, tip.response)) {
    if (pending.phase === "foundation") {
      await proveAwsRefusedFoundation(read, input, intent, pending, checking);
      return { notLanded: true };
    }
    if (pending.phase === "delete") awsRecordedDeletion(tip, chain, pending);
    const prior = receipts.length === 0 ? chain.slice(1) : chain;
    const { active } = await proveAwsLiveRecovery(read, clock, target, prior, undefined, checking, pending);
    return { notLanded: true, active };
  }
  if (pending?.phase === "foundation") {
    checking("DescribeStacks (first create)", intent.stackName, pending.requestToken);
    if (await readAwsStack(read, config, identity, intent.stackName) === undefined) {
      checking("DescribeStacks (name absent, no definitive CreateStack rejection recorded)", intent.stackName, pending.requestToken);
      ownership("The first CreateStack may still be accepted despite the currently absent name.");
    }
  }
  if (pending !== undefined && (pending.action === "CreateStack" || pending.action === "UpdateStack")) {
    const create = pending.phase === "foundation";
    const identifier = intent.stackId ?? intent.stackName;
    checking("DescribeStacks (accepted request without a recorded result)", identifier, pending.requestToken);
    const live = await readAwsStack(read, config, identity, identifier);
    if (live === undefined) ownership("AWS accepted the recorded request but the exact stack is missing.");
    const outcome = awsStackOutcome(live.status, create);
    if (outcome !== undefined) {
      proveStackOwner(live, input);
      if (live.nonce !== intent.operationNonce && live.nonce !== chain[1]?.intent.operationNonce) throw awsBusy();
      checking("DescribeStackEvents (the recorded request's own events)", live.id, pending.requestToken);
      const events = await readAwsRequestEvents(read, live.id, pending.requestToken);
      if (outcome === "rolled-back" && awsRollbackProof(events, create).kind === "rolled-back") {
        if (create) return { rolledBackCreate: { stack: live, request: pending } };
        const committed = lastAwsStackReceipt(receipts) ?? lastAwsStackReceipt(chain[1]?.receipts ?? []);
        if (committed?.fields.templateDigest === undefined) ownership("The rolled-back update has no committed template to prove.");
        checking("ListStackResources and the native inventory of the previous committed phase", live.id, committed.fields.templateDigest);        const { active } = await proveAwsLiveRecovery(read, clock, target, receipts.length === 0 ? chain.slice(1) : chain, undefined, checking);
        return { notLanded: true, active };
      }
      // Still rolling back, the rollback itself failed, or the events do not tie the rolled-back status to this request:
      // the outcome stays unproved.
      throw awsIndeterminate("AWS did not prove the outcome of the recorded request.", awsUnprovedDiagnostics(live.status, events));
    }
  }
  // The recorded delete of a rolled-back first create, with or without a result, is proved from reads and never resent.
  const rolledBackDelete = pending?.action === "DeleteStack" && pending.fields.rolledBackCreate === true ? pending
    : pending === undefined && receipts.length === 2 && receipts[0]?.fields.rolledBackCreate === true &&
      receipts[1]?.phase === "delete" && receipts[1].fields.rolledBackCreate === true ? undefined : false;
  if (rolledBackDelete !== false) {
    const deletion = rolledBackDelete ?? receipts[1]!;
    const identifier = deletion.fields.stackId!;
    checking("DescribeStacks (recorded delete of the rolled-back first create)", identifier, deletion.requestToken);
    // Absent means the exact stack's own DELETE_COMPLETE record with this request's delete events, or that record under
    // the journal's acknowledged response; a name that is merely absent is not proof.
    const exact = await readAwsStack(read, config, identity, identifier);
    if (exact === undefined) ownership("AWS did not confirm the recorded delete of the rolled-back first create.");
    proveStackOwner(exact, { ...input, identity: intent });
    if (exact.status === "DELETE_IN_PROGRESS") {
      throw awsIndeterminate("AWS is still deleting the rolled-back first create.",
        [{ code: "AWS-STACK-STATUS", source: "aws", message: exact.status }]);
    }
    if (exact.status !== "DELETE_COMPLETE") ownership("The recorded delete of the rolled-back first create did not land.");
    if (rolledBackDelete !== undefined && tip.response?.kind !== "acknowledged") {
      checking("DescribeStackEvents (DELETE_COMPLETE)", identifier, deletion.requestToken);
      if (!await readAwsCommitEvents(read, identifier, deletion.requestToken, "DELETE_COMPLETE")) {
        ownership("AWS did not confirm the recorded delete of the rolled-back first create.");
      }
    }
    checking("DescribeStacks (name absence)", intent.stackName, deletion.requestToken);
    if (await readAwsStack(read, config, identity, intent.stackName) !== undefined) ownership("The AWS stack name has been reused.");
    checking("ListStackResources (retained members)", identifier, deletion.requestToken);
    return { rolledBackDelete, retained: await readAwsRetainedMembers(read, identifier) };
  }
  if (pending === undefined && receipts.length === 1 && receipts[0]?.fields.rolledBackCreate === true) {
    // The rollback was recorded and the delete not yet sent.
    const recorded = receipts[0]!;
    checking("DescribeStacks (recorded rolled-back first create)", recorded.fields.stackId!, recorded.requestToken);
    const live = await readAwsStack(read, config, identity, recorded.fields.stackId!);
    if (live === undefined || live.status !== "ROLLBACK_COMPLETE") ownership("The recorded rolled-back first create is no longer in that state.");
    proveStackOwner(live, { ...input, identity: intent });
    return { rolledBackCreate: { stack: live } };
  }
  const deletion = pending?.phase === "delete" ? pending : receipts.find(({ phase }) => phase === "delete");
  if (deletion !== undefined) {
    checking("DescribeStacks and the recorded DeleteStack inventory", intent.stackId ?? intent.stackName, deletion.requestToken);
    const tombstone = awsRecordedDeletion(tip, chain, deletion);
    if (!await proveAwsDeleted(read, input, intent, deletion.requestToken, tombstone, checking)) {
      ownership("AWS did not confirm the committed delete and exact absence.");
    }
    return { tombstone, ...(pending === deletion ? { result: pending } : {}) };
  }
  const refused = tip.notLanded !== undefined && isAwsStackRefusal(tip.notLanded.action, tip.response) ? tip.notLanded : undefined;
  return proveAwsLiveRecovery(read, clock, target, chain, pending, checking, refused);
}

async function proveAwsLiveRecovery(
  read: AwsRead, clock: AwsClock, target: AwsTargetInspection, chain: readonly AwsGenerationEvidence[], pending: AwsPhaseReceipt | undefined,
  checking: AwsEvidenceCheck, refused?: AwsPhaseReceipt,
): Promise<AwsLiveRecovery> {
  const { input } = target;
  const { config, identity } = input;
  const [tip] = chain;
  if (tip === undefined) ownership("There is no prior AWS generation to corroborate the refused operation.");
  const { intent, receipts } = tip;
  const committed = lastAwsStackReceipt(receipts);
  const change = pending !== undefined && isAwsStackReceipt(pending) ? pending : committed;
  const prior = committed ?? lastAwsStackReceipt(chain[1]?.receipts ?? []);
  if (change === undefined || (change !== pending && change.fields.resources === undefined) ||
      (change === pending && change.phase !== "foundation" && prior?.fields.resources === undefined)) {
    ownership("The interrupted AWS operation has no exact stack phase and resource inventory.");
  }
  const quiesce = pending?.phase === "quiesce" ? pending : undefined;
  const inspectTasks = new Set(quiesce?.fields.predecessorTaskArns);
  if (quiesce !== undefined && quiesce.fields.predecessorTaskArns === undefined) {
    ownership("The interrupted quiesce has no recorded predecessor task inventory.");
  }
  const settled = tip.promotion !== undefined && target.history.current?.generationId === intent.generationId;
  if (tip.promotion !== undefined && !settled) inspectTasks.add(tip.promotion.deployment.taskArn);
  let result = pending;
  if (pending?.phase === "migration") {
    const { fields, phase, requestToken } = pending;
    const cluster = awsArn(config, "ecs", `cluster/${awsResourceNames(input.identity).cluster}`);
    checking("ListTasks/DescribeTasks (startedBy, exact task and exit code)", cluster, fields.taskDefinitionArn, requestToken);
    const logical = "MigrationDefinition";
    if (fields.stackId !== change.fields.stackId || fields.taskDefinitionArn === undefined ||
        fields.taskDefinitionArn !== change.fields.resources?.find(({ logicalId }) => logicalId === logical)?.id ||
        fields.imageDigest === undefined || fields.imageDigest !== awsKnownImages(chain).get(intent.generationId)?.digest) {
      ownership("The interrupted RunTask request does not match the exact candidate.");
    }
    const { taskDefinitionArn, imageDigest } = fields;
    const job = await beforeDeadline(clock, AWS_JOB_OBSERVATION_MS, () =>
      readAwsJobExit(read, input, cluster, { generationId: intent.generationId, imageDigest }, phase, taskDefinitionArn, requestToken, undefined));
    if (job === undefined) ownership("ECS did not prove one stopped task and its exit code.");
    result = { ...pending, fields: { ...fields, taskArn: job.arn, exitCode: job.exitCode, startedBy: requestToken,
      ...(job.interfaceId === undefined ? {} : { eniId: job.interfaceId }) } };
  }
  // A publication the push interrupted: fresh reads decide it before the inventory is checked against receipts,
  // because a publication's digest is only known once the landed tag is read back.
  if (pending?.action === "PutImage") {
    const repository = awsResourceNames(identity).repository;
    checking("DescribeImages", awsArn(config, "ecr", `repository/${repository}`), pending.fields.imageTag,
      pending.fields.imageDigest, pending.requestToken);
    const proved = await proveAwsRegistryWrite(read, { name: repository, arn: awsArn(config, "ecr", `repository/${repository}`) },
      pending.fields);
    if (proved === false) ownership("ECR did not prove the exact recorded publication.");
    result = { ...pending, fields: { ...pending.fields, ...proved } };
  }
  const observed = result === undefined ? receipts : [...receipts, result];
  const jobs = settled ? [] : observed.filter(({ action }) => action === "RunTask");
  for (const { fields: { taskArn } } of jobs) if (taskArn !== undefined) inspectTasks.add(taskArn);
  // A job whose durable result receipt recorded it STOPPED with its exit code is terminal: ECS may expire it. A stopped task
  // never runs again, so its absence needs no drain first: a stack at desired 0 must still drain below, and at desired 1 the
  // next deploy or destroy quiesces and drains it from fresh reads before any other write. A pending job was observed above
  // from fresh reads only; its success is never inferred.
  const terminal = new Set(receipts.flatMap(({ action, fields: { taskArn, exitCode } }) =>
    action === "RunTask" && taskArn !== undefined && exitCode !== undefined ? [taskArn] : []));
  const observedChain = [{ ...tip, receipts: observed }, ...chain.slice(1)];
  const active = await inspectAwsLive(target, read, observedChain, change, (change === pending ? prior : change)?.fields.resources,
    [...inspectTasks], checking, refused?.requestToken, terminal);
  const { native } = active;
  if ((refused !== undefined && refused.fields.stackId !== native.stack.id) ||
      observed.some(({ fields }) => fields.stackId !== undefined && fields.stackId !== native.stack.id)) {
    checking("DescribeStacks (request UUID agreement)", native.stack.id, refused?.requestToken ?? change.requestToken);
    ownership("A receipt does not belong to the exact live stack.");
  }
  for (const { requestToken, fields } of jobs) {
    checking("DescribeTasks (recorded STOPPED status and exit code)", native.ecs.clusterArn, fields.taskArn, requestToken);
    if (fields.taskArn !== undefined && native.expiredTasks.includes(fields.taskArn)) continue;
    const observedTask = native.tasks.find(({ arn }) => arn === fields.taskArn);
    if (fields.exitCode === undefined || observedTask?.exitCode !== fields.exitCode || observedTask.status !== "STOPPED" ||
        observedTask.interfaceId !== fields.eniId) ownership("The exact ECS job does not match its recorded exit evidence.");
  }
  if (native.stack.desired === 0 && !isAwsDrained(native)) {
    const live = native.tasks.filter(({ status }) => status !== "STOPPED").map(({ arn }) => arn);
    if (live.length !== 0) checking("DescribeTasks (predecessors are not STOPPED)", native.ecs.clusterArn, change.requestToken, ...live);
    else if (native.targets.length !== 0) checking("DescribeTargetHealth (targets still registered)", native.members.TargetGroup?.id, change.requestToken);
    else checking("DescribeServices (service not quiescent)", native.ecs.serviceArn ?? "", change.requestToken);
    ownership("The exact predecessor and task network have not drained.");
  }
  if (result === change) {
    result = { ...change, fields: { ...change.fields, stackId: native.stack.id,
      resources: native.stack.desired === 0 ? [...native.resources, ...awsTaskReceipt(native)] : native.resources } };
  }
  checking("ListSecretVersionIds (exact ARN and current version)", native.secret.resource.id, awsLatestVersion(observedChain));
  requireAwsVersions(native, observedChain, awsLatestVersion(observedChain));
  checking("ListImages/DescribeImages (exact immutable image inventory)", native.repository.arn);
  const known = awsKnownImages(observedChain);
  await readAwsImages(read, native.repository, known);
  return { active, ...(result === undefined ? {} : { result }) };
}

export async function reconcileAwsTarget(api: AwsApi, clock: AwsClock, target: AwsTargetInspection): Promise<AwsTargetInspection> {
  if (!awsNeedsRecovery(target.history)) return target;
  const { layout, input, history } = target;
  const [tip, ...earlier] = history.generations;
  const { intent, pending } = tip!;
  let reads = "the recorded AWS request and local journal";
  let ids = [intent.stackId ?? intent.stackName, pending?.requestToken ?? intent.generationId];
  const checking: AwsEvidenceCheck = (next, ...identities) => {
    reads = next;
    ids = identities.filter((id): id is string => id !== undefined);
  };
  let proof: AwsRecovery;
  try {
    proof = await proveAwsRecovery(api, clock, target, tip!, checking);
  } catch (error: unknown) {
    if (error instanceof EveCliError && (error.code === "EVE_AWS_SCOPE_MISMATCH" || error.code === "DEPLOY_INDETERMINATE")) throw error;
    throw awsIndeterminate(`AWS reconciliation could not prove ${reads} for ${[...new Set(ids)].join(", ")}.`);
  }
  await api.assertScope();
  const fresh = await readAwsHistory(layout);
  if (JSON.stringify(fresh) !== JSON.stringify(history)) throw awsBusy();
  const journal = await openAwsJournal(layout, intent, "recover");
  if ("abort" in proof) {
    await journal.abort(history.current?.pointer);
    return reconcileAwsTarget(api, clock, await readAwsTarget(input.config, layout.selector, input));
  }
  if ("rolledBackDelete" in proof) {
    if (proof.rolledBackDelete !== undefined) await journal.writeReceipt("result", proof.rolledBackDelete);
    await journal.rolledBack(history.current?.pointer, proof.retained);
    return reconcileAwsTarget(api, clock, await readAwsTarget(input.config, layout.selector, input));
  }
  if ("rolledBackCreate" in proof) {
    // The proof above read only; the delete is journaled here like any other write, after the history was rechecked.
    const { stack, request } = proof.rolledBackCreate;
    const retained = await deleteAwsRolledBackCreate(api, clock, input, journal, intent, stack, request);
    await journal.rolledBack(history.current?.pointer, retained);
    return reconcileAwsTarget(api, clock, await readAwsTarget(input.config, layout.selector, input));
  }
  if ("notLanded" in proof) {
    await journal.markNotLanded(history.current?.pointer);
    const refreshed = await readAwsTarget(input.config, layout.selector, input);
    return proof.active === undefined ? refreshed
      : { ...refreshed, active: { ...proof.active, chain: awsBirthHistory(refreshed.history) } };
  }
  if (proof.result !== undefined) await journal.writeReceipt("result", proof.result);
  if ("tombstone" in proof) {
    await journal.tombstone(proof.tombstone, history.current?.pointer);
    return readAwsTarget(input.config, layout.selector, input);
  }
  const { active } = proof;
  const settled = { intent, receipts: [...tip!.receipts, ...(proof.result === undefined ? [] : [proof.result])],
    ...(tip!.notLanded === undefined ? {} : { notLanded: tip!.notLanded }),
    ...(tip!.promotion === undefined ? {} : { promotion: tip!.promotion }) };
  return { ...target, history: { ...history, generations: [settled, ...earlier] }, active: { ...active, chain: [settled, ...active.chain.slice(1)] } };
}

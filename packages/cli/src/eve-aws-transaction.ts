import { randomUUID } from "node:crypto";

import { proveAwsNamesFree } from "./eve-aws-absence.js";
import { AwsNotSettled, type AwsApi, type AwsClock, type AwsData, beforeDeadline, ownership } from "./eve-aws-api.js";
import { type AwsPreparedRuntime } from "./eve-aws-build.js";
import { EVE_AWS_CONNECTIVITY_SOURCE } from "./eve-aws-connectivity.js";
import { AWS_DIGEST, AWS_GENERATION_ID, type AwsCandidateSummary, type AwsDeployment, awsFailure, awsResourceNames, awsTags, awsWithCleanupFailure } from "./eve-aws-contract.js";
import {
  type AwsKnownRelease, type AwsTargetInspection, awsKnownImages, awsLatestVersion, awsTaskResolver,
  inspectAwsTarget, readAwsTarget, requireAwsVersions,
} from "./eve-aws-inspect.js";
import { type AwsJournal, awsBusy, awsCleanup, awsIndeterminate, awsMutations, isAwsRefusedWrite } from "./eve-aws-mutation.js";
import {
  type AwsNative, type AwsTaskResolver, awsTaskReceipt, compareAwsMembers, inspectAwsNative, isAwsDrained, proveAwsRolledBackUpdate,
  readAwsOwnedRepository,
} from "./eve-aws-native.js";
import { readAwsSubnetCapacity, requireAwsAlbCapacity, verifyAwsCertificate } from "./eve-aws-network.js";
import { awsKnownStackIds, deleteAwsRolledBackCreate, readAwsRolledBackRetained, reconcileAwsTarget } from "./eve-aws-reconcile.js";
import { publishAwsImage, readAwsImages, type AwsMutation } from "./eve-aws-registry.js";
import { proveAwsSecretAbsent, readAwsSecret } from "./eve-aws-secret.js";
import {
  type AwsServingTransport, awsCandidateNotQuiesced, awsCandidateQuiesced, awsPublicDns, awsServingFailed, proveAwsServingEni, rejectAwsFenceExit,
} from "./eve-aws-serving.js";
import {
  type AwsRequestEvents, type AwsStack, awsRolledBackDiagnostics, awsRollbackProof, awsStackOutcome, awsUnprovedDiagnostics,
  isStableAwsStack, proveStackOwner, readAwsCommitEvents, readAwsRequestEvents, readAwsStack,
} from "./eve-aws-stack.js";
import {
  type AwsIntent, type AwsNativeIdentity, type AwsPromotion, type AwsReceiptFields, acquireAwsTargetLock, openAwsJournal, readAwsCurrent, releaseAwsTargetLock,
} from "./eve-aws-state.js";
import { type AwsStackChange, type AwsStackInput, awsTemplateDigest, renderAwsStackPhase } from "./eve-aws-template.js";
import type { EveRuntimeConfig } from "./eve-runtime-config.js";
import { type EveCliDiagnostic, EveCliError } from "./eve.js";
import { AWS_JOB_OBSERVATION_MS, readAwsJobExit } from "./eve-aws-jobs.js";

const STACK_TIMEOUT = 15 * 60_000;
// How long the activated service has to prove its sole healthy task through the load balancer, from the activation's return.
// Live starts measured 150 to 227 seconds from the image pull's end to the first admitted request (run 11), so the deadline
// sits above that range; a slower one fails as EVE_HEALTH_FAILED, whose remediation names the task, target and endpoint.
const SERVING_DEADLINE = 300_000;

const ROLLED_BACK = {
  first: "CloudFormation rolled back the first candidate update. The stack is back on its first create and is not serving.",
  candidate: "CloudFormation rolled back the candidate update. The previous revision stays at desired 0 and is not serving.",
  activate: "CloudFormation rolled back the activation. The new revision stays at desired 0 and is not serving.",
} as const;

export interface AwsRemote {
  readonly api: AwsApi;
  readonly clock: AwsClock;
  readonly serving: AwsServingTransport;
}

export async function withAwsLock<T>(
  layout: AwsTargetInspection["layout"], operation: AwsIntent["operation"], nonce: string, run: () => Promise<T>,
): Promise<T> {
  const lock = await acquireAwsTargetLock(layout, operation, nonce);
  const settled = await Promise.resolve().then(run).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  const released = await releaseAwsTargetLock(layout, lock).catch(() => false);
  if ("error" in settled) {
    const { error } = settled;
    if (released) throw error;
    const cleanup = awsCleanup();
    if (!(error instanceof EveCliError)) throw cleanup;
    throw awsWithCleanupFailure(error, cleanup);
  }
  if (!released) throw awsCleanup();
  return settled.value;
}

export function awsIntentBase(
  inspected: AwsTargetInspection, generationId: string, nonce: string, templateDigest: string,
): Omit<AwsIntent, "operation"> {
  return {
    ...inspected.input.identity, ...inspected.pins,
    schemaVersion: 1 as const, target: "aws" as const, generationId, operationNonce: nonce,
    priorGenerationId: inspected.history.generations[0]?.intent.generationId ?? null, stackName: awsResourceNames(inspected.input.identity).stack,
    stackId: inspected.active?.native.stack.id ?? null, templateDigest,
  };
}

export function awsStackOperation(
  remote: AwsRemote, input: AwsStackInput, journal: AwsJournal, intent: AwsIntent, pointer: string | undefined,
) {
  const { api, clock } = remote;
  const mutate = awsMutations(api, clock, journal, intent);
  const names = awsResourceNames(input.identity);
  const read = api.read;
  const requireLive = async (prior: AwsNative): Promise<AwsStack> => {
    const live = await readAwsStack(read, input.config, input.identity, prior.stack.id);
    if (live === undefined || live.id !== prior.stack.id) ownership("The exact recorded CloudFormation stack is missing.");
    proveStackOwner(live, input);
    if (live.nonce !== prior.stack.nonce) throw awsBusy();
    if (!isStableAwsStack(live.status) || live.status !== prior.stack.status || live.desired !== prior.stack.desired) {
      ownership("The exact stack no longer has its proved committed phase.");
    }
    return live;
  };
  const refresh = async (prior: AwsNative, tasks: AwsTaskResolver, exactTasks: readonly string[] = []): Promise<AwsNative> => {
    const snapshot = await inspectAwsNative(input, await requireLive(prior), prior.digest, read, tasks, exactTasks);
    compareAwsMembers(prior.resources, snapshot.resources);
    return snapshot;
  };
  const change = async (
    change: AwsStackChange, prior: AwsNative | undefined, taskResolver: AwsTaskResolver,
    guard: () => Promise<readonly string[] | void>, drain = false,
  ): Promise<AwsNative> => {
    const create = change.phase === "foundation";
    const identifier = prior?.stack.id ?? names.stack;
    if (create === (prior !== undefined)) ownership("The stack request does not match its recorded create or update phase.");
    const template = "template" in change ? { TemplateBody: JSON.stringify(change.template) } : { UsePreviousTemplate: true };
    const digest = "template" in change ? awsTemplateDigest(change.template) : prior!.digest;
    const wanted: 0 | 1 = change.phase === "activate" ? 1 : 0;
    const exactTasks = new Set(prior?.tasks.filter((task) => task.status !== "STOPPED").map((task) => task.arn));
    const fields: AwsReceiptFields = {
      ...(prior === undefined ? {} : { stackId: prior.stack.id }), templateDigest: digest, desiredCount: wanted,
    };
    let rollingBack: readonly EveCliDiagnostic[] | undefined;
    const send = () => mutate({
      phase: change.phase, action: create ? "CreateStack" : "UpdateStack", timeout: STACK_TIMEOUT,
      guard: async () => {
        const predecessors = await guard();
        if (drain && predecessors !== undefined) for (const arn of predecessors) exactTasks.add(arn);
        if (change.phase === "quiesce") return { predecessorTaskArns: [...exactTasks].sort() };
      },
      fields,
      send: (token) => api.write(create ? "CreateStack" : "UpdateStack", {
        StackName: identifier, ClientRequestToken: token, Parameters: change.parameters, ...template,
        ...(input.config.cfnRoleArn === undefined ? {} : { RoleARN: input.config.cfnRoleArn }),
        ...(create ? { Tags: change.tags } : {}),
        ...("stackPolicy" in change ? { StackPolicyBody: JSON.stringify(change.stackPolicy) } : {}),
        Capabilities: ["CAPABILITY_NAMED_IAM"],
      }),
      // An update with no AWS answer may be resent once when the stack is still settled on the prior committed state and no
      // event of the stack carries the token. A first create has no stack to read, so it is never resent.
      ...(prior === undefined ? {} : { resendable: async (token: string) => {
        const live = await readAwsStack(read, input.config, input.identity, prior.stack.id);
        if (live === undefined || live.id !== prior.stack.id || live.nonce !== prior.stack.nonce || !isStableAwsStack(live.status) ||
            live.status !== prior.stack.status || live.desired !== prior.stack.desired) return false;
        return !(await readAwsRequestEvents(read, live.id, token)).matched;
      } }),
      observe: async (reply, token) => {
        const stack = await readAwsStack(read, input.config, input.identity, identifier);
        if (stack === undefined) return undefined;
        if ((reply !== undefined && reply.StackId !== stack.id) || (prior !== undefined && stack.id !== prior.stack.id)) {
          ownership("CloudFormation acknowledged a different native stack.");
        }
        proveStackOwner(stack, input);
        if (stack.nonce !== intent.operationNonce && stack.nonce !== prior?.stack.nonce) throw awsBusy();
        const outcome = awsStackOutcome(stack.status, create);
        if (outcome !== undefined) {
          const events = await readAwsRequestEvents(read, stack.id, token);
          if (outcome === "rolled-back") {
            const settled = await awsRolledBack(stack, events, token, fields, change.phase, prior!, taskResolver, drain ? [...exactTasks] : [])
              .catch((error: unknown) => { if (error instanceof AwsNotSettled) return undefined; throw error; });
            return settled === undefined ? undefined : { failed: settled };
          }
          const diagnostics = awsUnprovedDiagnostics(stack.status, events);
          if (outcome === "failed") throw awsIndeterminate(undefined, diagnostics);
          rollingBack = diagnostics;
          return undefined;
        }
        const commit = create ? "CREATE_COMPLETE" : "UPDATE_COMPLETE";
        if (stack.nonce !== intent.operationNonce || stack.status !== commit || stack.desired !== wanted ||
            !await readAwsCommitEvents(read, stack.id, token, commit)) return undefined;
        const result = await inspectAwsNative(input, stack, digest, read, taskResolver, drain ? [...exactTasks] : [])
          .catch((error: unknown) => { if (error instanceof AwsNotSettled) return undefined; throw error; });
        if (result === undefined) return undefined;
        if (prior !== undefined) compareAwsMembers(prior.resources, result.resources, change.phase === "candidate");
        if (drain) {
          for (const task of result.tasks) if (task.status !== "STOPPED") exactTasks.add(task.arn);
          if (!isAwsDrained(result)) return undefined;
        }
        return { result, fields: { stackId: stack.id, resources: drain ? [...result.resources, ...awsTaskReceipt(result)] : result.resources } };
      },
    });
    try {
      return await send();
    } catch (error) {
      if (rollingBack === undefined || !(error instanceof EveCliError) || error.code !== "DEPLOY_INDETERMINATE") throw error;
      throw new EveCliError({ code: error.code, source: "aws", message: error.message, remediation: error.remediation,
        diagnostics: [...error.diagnostics, ...rollingBack] });
    }
  };
  // CloudFormation rolled the request back, by its own events for this request's token. A first create is deleted under
  // the ownership proof; an update is proved back on the previous committed state and its generation recorded as not
  // landed. Both answer a definite code; anything short of that proof stays indeterminate.
  const awsRolledBack = async (
    stack: AwsStack, events: AwsRequestEvents, token: string, fields: AwsReceiptFields, phase: AwsStackChange["phase"],
    prior: AwsNative, taskResolver: AwsTaskResolver, exactTasks: readonly string[],
  ): Promise<EveCliError> => {
    const proof = awsRollbackProof(events, fields.stackId === undefined);
    if (proof.kind !== "rolled-back") throw awsIndeterminate("AWS did not prove that this request rolled back.", awsUnprovedDiagnostics(stack.status, events));
    const diagnostics = awsRolledBackDiagnostics(proof, stack.status);
    if (fields.stackId === undefined) {
      const retained = await deleteAwsRolledBackCreate(api, clock, input, journal, intent, stack, {
        phase: "foundation", action: "CreateStack", sequence: 1, requestToken: token, fields,
      });
      await journal.rolledBack(pointer, retained);
      return awsFailure("EVE_AWS_CREATE_ROLLED_BACK",
        "CloudFormation rolled back the first stack creation and Eden deleted the rolled-back stack under its ownership proof.",
        [...diagnostics, ...retained.map((member) => ({ code: "AWS-RETAINED", source: "aws" as const,
          message: `${member.logicalId} ${member.kind} ${member.id}` }))]);
    }
    await proveAwsRolledBackUpdate(read, input, prior, stack, taskResolver, exactTasks);
    await journal.markNotLanded(pointer);
    const message = phase === "candidate" ? (prior.stack.status === "CREATE_COMPLETE" ? ROLLED_BACK.first : ROLLED_BACK.candidate)
      : phase === "activate" ? ROLLED_BACK.activate
        : `CloudFormation rolled back the quiesce. The stack is back on its committed state at desired ${prior.stack.desired}.`;
    return awsFailure("EVE_AWS_UPDATE_ROLLED_BACK", message, diagnostics);
  };
  const registryMutation = (phase: "image" | "untag", guard: (action: string) => Promise<void>): AwsMutation =>
    (action, request, fields, evidence) => mutate({
      phase, action: action as "InitiateLayerUpload", fields, timeout: 25_000, guard: () => guard(action),
      send: () => api.write(action, request),
      observe: async (reply) => {
        const result = await evidence(reply);
        return result === undefined ? undefined : { result, fields: result };
      },
    });
  return { mutate, refresh, requireLive, change, registryMutation };
}

export interface AwsDeployProof {
  readonly promotion: AwsPromotion;
  /** The storage earlier rolled-back first creates retained, read before the promotion, and the foreign occupants beside it. */
  readonly retained: readonly AwsNativeIdentity[];
  readonly foreign: readonly AwsNativeIdentity[];
  /** Retained members of rolled-back attempts the reads could not verify: listed from the journal, never as absent. */
  readonly unverified: readonly AwsNativeIdentity[];
}

export async function deployAwsTransaction(
  remote: AwsRemote, target: AwsTargetInspection, ready: AwsPreparedRuntime, runtimeConfig: EveRuntimeConfig,
  summary: AwsCandidateSummary, configuration: { readonly databaseFingerprint: string; readonly secretKeys: readonly string[] },
  entrySource: string, onPromotion: (proof: AwsDeployProof) => void,
): Promise<AwsDeployProof> {
  const { api, clock, serving } = remote;
  const { layout } = target;
  const { generationId } = summary;
  const nonce = randomUUID();
  const secretVersion = randomUUID();
  if (!AWS_GENERATION_ID.test(generationId) || !AWS_DIGEST.test(ready.archive.configDigest) ||
      (summary.imageDigest !== undefined && summary.imageDigest !== ready.imageId && summary.imageDigest !== ready.archive.digest)) {
    ownership("The deploy does not have the exact verified local image and release identity.");
  }
  const candidate: AwsKnownRelease = { generationId, imageDigest: ready.archive.digest };
  await ready.revalidate();
  await runtimeConfig.revalidate();
  return withAwsLock(layout, "deploy", nonce, async () => {
    await api.assertScope();
    const locked = await readAwsTarget(api, target.input.config, layout.selector, target.input);
    if (JSON.stringify(locked.history) !== JSON.stringify(target.history) ||
        locked.input.identity.instance !== target.input.identity.instance) throw awsBusy();
    const reconciled = await reconcileAwsTarget(api, clock, locked);
    const inspected = reconciled.active === undefined ? await inspectAwsTarget(api.read, reconciled) : reconciled;
    const { input, active } = inspected;
    const chain = active?.chain ?? [];
    const previous = chain.find(({ intent }) => intent.operation === "deploy")?.intent;
    if (previous?.operation === "deploy" && previous.databaseFingerprint !== configuration.databaseFingerprint) {
      throw awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The direct database fingerprint does not match the recorded AWS target.");
    }
    const build = renderAwsStackPhase(input, { phase: "candidate", candidate: {
      release: generationId, imageDigest: candidate.imageDigest, secretVersion,
      secretKeys: configuration.secretKeys, entrySource, connectivitySource: EVE_AWS_CONNECTIVITY_SOURCE,
    } });
    if (build.phase !== "candidate") ownership("The exact candidate stack template could not be rendered.");
    const first = active === undefined
      ? renderAwsStackPhase(input, { phase: "foundation", nonce })
      : renderAwsStackPhase(input, { phase: "quiesce", nonce });
    const digest = first.phase === "foundation" ? awsTemplateDigest(first.template) : active!.native.digest;
    const intent: AwsIntent = {
      ...awsIntentBase(inspected, generationId, nonce, digest), operation: "deploy",
      candidate: { sourceDigest: summary.sourceDigest, outputDigest: summary.outputDigest, imageId: ready.archive.configDigest },
      databaseFingerprint: configuration.databaseFingerprint, secretVersion, secretKeys: configuration.secretKeys,
    };
    // Every path to a first CreateStack passes here, a reconciled-empty target and a refused create proved not landed too,
    // before the intent is opened, so a refusal leaves no intent that would pin the refused subnets. Reconciliation above may
    // already have sent the owned recovery DeleteStack of a rolled-back first create; that delete is accepted before this
    // refusal, which only keeps a new create from being sent.
    if (active === undefined) requireAwsAlbCapacity(await readAwsSubnetCapacity(input.config, api.read));
    // Earlier rolled-back first creates keep their storage until a read shows it gone; the result lists what is still
    // there. The reads run before this command writes anything, so a failing read of an abandoned attempt can never
    // gate the promotion halfway: it degrades the old inventory to unverified instead. The serving stack is already
    // one of the history's known stack ids, so its own members are left to their own listing.
    const retainedReads = await readAwsRolledBackRetained(api.read, input, inspected.history.rolledBackCreates,
      awsKnownStackIds(inspected.history), inspected.pins);
    const journal = await openAwsJournal(layout, intent, "start");
    const operation = awsStackOperation(remote, input, journal, intent, inspected.history.current?.pointer);
    const jobs = new Map<string, string>();
    const { known, removed } = awsKnownImages(chain);
    const oldSecret = awsLatestVersion(chain);
    const oldResolver = awsTaskResolver(chain);
    const candidateResolver = awsTaskResolver(chain, candidate, jobs);
    let native = await operation.change(first, active?.native, oldResolver, async () => {
      await ready.revalidate();
      await runtimeConfig.revalidate();
      if (active === undefined) {
        if (await readAwsStack(api.read, input.config, input.identity, intent.stackName) !== undefined) {
          ownership("The stack name is no longer free.");
        }
        await proveAwsNamesFree(input.config, input.identity, api.read, (name, arn) => proveAwsSecretAbsent(api.read, input.config, name, arn));
      } else {
        const current = await operation.refresh(active.native, oldResolver, active.taskArns);
        requireAwsVersions(current, chain, oldSecret);
        await readAwsImages(api.read, current.repository, known, removed);
        await verifyAwsCertificate(input.config, api.read, () => clock.now());
        return current.tasks.filter((task) => task.status !== "STOPPED" || active.taskArns.includes(task.arn))
          .map((task) => task.arn);
      }
    }, true);
    requireAwsVersions(native, chain, oldSecret);
    await readAwsImages(api.read, native.repository, known, removed);
    await publishAwsImage(api.read, operation.registryMutation("image", async (action) => {
      await operation.requireLive(native);
      const repository = await readAwsOwnedRepository(input, api.read, native.repository.resource);
      compareAwsMembers([native.repository.resource], [repository.resource]);
      if (action === "PutImage") await readAwsImages(api.read, repository, known, removed);
    }), native.repository, generationId, ready.archive);
    known.set(generationId, { digest: ready.archive.digest, configDigest: ready.archive.configDigest });
    await operation.mutate({
      phase: "secret", action: "PutSecretValue", timeout: 45_000, token: secretVersion,
      fields: { stackId: native.stack.id, secretArn: native.secret.resource.id, secretVersion },
      guard: async () => {
        await runtimeConfig.revalidate();
        const current = await operation.refresh(native, oldResolver);
        requireAwsVersions(current, chain, oldSecret);
        if (!isAwsDrained(current)) ownership("The task network has not drained before writing the runtime secret.");
      },
      send: () => runtimeConfig.withProtectedValues((values) => api.write("PutSecretValue", {
        SecretId: native.secret.resource.id, ClientRequestToken: secretVersion, VersionStages: ["AWSCURRENT"], SecretString: JSON.stringify(values),
      })),
      observe: async (reply) => {
        if (reply !== undefined && (reply.ARN !== native.secret.resource.id || reply.VersionId !== secretVersion)) {
          ownership("Secrets Manager acknowledged a different resource or version.");
        }
        await operation.requireLive(native);
        const secret = await readAwsSecret(input, api.read, native.secret.resource);
        compareAwsMembers([native.secret.resource], [secret.resource]);
        if (secret.current !== secretVersion || !secret.versions.has(secretVersion)) return undefined;
        requireAwsVersions({ ...native, secret }, chain, secretVersion);
        return { result: secret };
      },
    });
    const guardedZero = async (resolver: AwsTaskResolver) => {
      const current = await operation.refresh(native, resolver);
      requireAwsVersions(current, chain, secretVersion);
      if (!isAwsDrained(current)) ownership("The exact task network is not proved stopped and drained.");
      await readAwsImages(api.read, current.repository, known, removed);
    };
    native = await operation.change(build, native, candidateResolver, () => guardedZero(oldResolver), true);
    for (const [phase, logicalId] of [["connectivity", "ConnectivityDefinition"], ["migration", "MigrationDefinition"]] as const) {
      const definition = native.ecs.definitions[logicalId];
      const taskGroup = native.members.TaskSecurityGroup?.id;
      if (definition === undefined || taskGroup === undefined) ownership("The exact stack job or task network is missing.");
      const task = await operation.mutate({
        phase, action: "RunTask", timeout: AWS_JOB_OBSERVATION_MS,
        fields: { stackId: native.stack.id, taskDefinitionArn: definition, imageDigest: candidate.imageDigest },
        guard: () => guardedZero(candidateResolver),
        send: (token) => {
          jobs.set(phase, token);
          return api.write("RunTask", {
            cluster: native.ecs.clusterArn, taskDefinition: definition, startedBy: token, clientToken: token,
            group: `eden-${token}`, count: 1, launchType: "FARGATE", platformVersion: "1.4.0", enableExecuteCommand: false,
            tags: Object.entries(awsTags(input.identity, phase, generationId, input.harnessTags)).map(([key, value]) => ({ key, value })),
            networkConfiguration: { awsvpcConfiguration: { assignPublicIp: "ENABLED", subnets: [...input.config.subnets],
              securityGroups: [taskGroup, ...(input.config.dbSecurityGroup === undefined ? [] : [input.config.dbSecurityGroup])] } },
          });
        },
        observe: async (reply, token) => {
          await operation.requireLive(native);
          const task = await readAwsJobExit(api.read, input, native.ecs.clusterArn, candidate, phase, definition, token, reply);
          if (task === undefined) return undefined;
          return { result: task, fields: { taskArn: task.arn, startedBy: token, exitCode: task.exitCode,
            ...(task.interfaceId === undefined ? {} : { eniId: task.interfaceId }) } };
        },
      });
      if (phase === "migration") rejectAwsFenceExit(task, "migration");
      if (task.exitCode !== 0) {
        throw phase === "connectivity"
          ? awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The exact task-network PostgreSQL connectivity job did not succeed.")
          : awsFailure("EVE_AWS_FENCE_FAILED", "The exact migration task did not succeed. Serving was not started.");
      }
      const drained = await beforeDeadline(clock, 120_000, async () => {
        const refreshed = await operation.refresh(native, candidateResolver, [task.arn]);
        return isAwsDrained(refreshed) ? refreshed : undefined;
      });
      if (drained === undefined) ownership("The completed job's task network has not drained.");
      native = drained;
    }
    // From the activation's send until its promotion is recorded, every exit answers for the candidate. Once the activation
    // is proved and nothing can name the candidate, it is re-proved, quiesced and drained before the original error
    // returns; when the activation is unproved, the cleanup fails, or the promotion may already name it, nothing more is
    // changed and the answer says it may still serve and bill.
    let stage: "unsent" | "sent" | "activated" | "promoting" = "unsent";
    let recording: AwsPromotion | undefined;
    const promote = async () => {
      native = await operation.change(renderAwsStackPhase(input, { phase: "activate" }), native, candidateResolver, async () => {
        await ready.revalidate();
        await runtimeConfig.revalidate();
        await guardedZero(candidateResolver);
        stage = "sent";
      });
      stage = "activated";
      const serviceDefinition = native.ecs.definitions.ServiceDefinition;
      const securityGroup = native.members.TaskSecurityGroup?.id;
      if (serviceDefinition === undefined || securityGroup === undefined) ownership("The activated stack has no exact service definition or task network.");
      const checkServingFence = (tasks: AwsNative["tasks"]) => {
        for (const task of tasks) {
          if (task.service && task.definition === serviceDefinition) rejectAwsFenceExit(task, "serving");
        }
      };
      checkServingFence(native.tasks);
      const servingProof = async (exactTasks: readonly string[] = []) => {
        const current = await operation.refresh(native, candidateResolver, exactTasks);
        requireAwsVersions(current, chain, secretVersion);
        checkServingFence(current.tasks);
        const service = current.ecs.service;
        const [primary] = Array.isArray(service?.deployments) ? service.deployments as AwsData[] : [];
        const tasks = current.tasks.filter((task) => task.status !== "STOPPED");
        const [task] = tasks;
        if (current.stack.desired !== 1 || service?.stable !== true || service.desiredCount !== 1 || service.runningCount !== 1 || service.pendingCount !== 0 ||
            !Array.isArray(service.deployments) || service.deployments.length !== 1 || primary?.status !== "PRIMARY" ||
            primary.rolloutState !== "COMPLETED" || primary.taskDefinition !== serviceDefinition ||
            tasks.length !== 1 || task?.definition !== serviceDefinition || task.status !== "RUNNING" || task.desired !== "RUNNING") return undefined;
        const eni = await proveAwsServingEni(input, api.read, task, securityGroup, current.targets);
        return eni === undefined ? undefined : { current, task, eniId: eni.eniId };
      };
      const proved = await beforeDeadline(clock, SERVING_DEADLINE, async () => {
        const found = await servingProof();
        return found !== undefined && await serving.healthy(found.current.albDnsName, input.config.hostname) ? found : undefined;
      });
      if (proved === undefined) throw awsServingFailed();
      const dns = await awsPublicDns(serving, input.config, proved.current.albDnsName);
      await ready.revalidate();
      await runtimeConfig.revalidate();
      await api.assertScope();
      const verified = await servingProof([proved.task.arn]);
      if (verified === undefined || verified.task.arn !== proved.task.arn || verified.eniId !== proved.eniId ||
          verified.current.albDnsName !== proved.current.albDnsName ||
          !await serving.healthy(proved.current.albDnsName, input.config.hostname)) throw awsServingFailed();
      await readAwsImages(api.read, verified.current.repository, known, removed);
      const deployment: AwsDeployment = {
        status: "deployed", origin: `https://${input.config.hostname}`, dns, stackId: verified.current.stack.id,
        taskDefinitionArn: serviceDefinition, taskArn: proved.task.arn, imageDigest: candidate.imageDigest,
      };
      const promotion: AwsPromotion = {
        deployment, templateDigest: native.digest, secretArn: verified.current.secret.resource.id,
        imageTag: generationId, eniId: proved.eniId, resources: verified.current.resources,
      };
      stage = "promoting";
      recording = promotion;
      await journal.promote(promotion, inspected.history.current?.pointer);
      return { promotion, retainedReads };
    };
    const activated = () => native;
    const promotionState = async (): Promise<"unpromoted" | "uncertain"> => {
      const evidence = await journal.promotionRecorded(recording!).catch(() => undefined);
      const current = await readAwsCurrent(layout).then((pointer) => pointer?.generationId ?? null, () => undefined);
      return evidence === false && current !== undefined && current !== generationId ? "unpromoted" : "uncertain";
    };
    const { promotion } = await promote().catch(async (error: unknown) => {
      if (stage === "unsent" || (stage === "sent" && (isAwsRefusedWrite(error) ||
          (error instanceof EveCliError && error.code === "EVE_AWS_UPDATE_ROLLED_BACK")))) throw error;
      if (stage === "sent") throw awsCandidateNotQuiesced(error, "activation-unproved");
      if (stage === "promoting" && await promotionState() === "uncertain") throw awsCandidateNotQuiesced(error, "promotion-uncertain");
      const candidateNative = activated();
      try {
        await operation.change(renderAwsStackPhase(input, { phase: "quiesce", nonce }), candidateNative, candidateResolver, async () => {
          const current = await operation.refresh(candidateNative, candidateResolver);
          return current.tasks.filter((task) => task.status !== "STOPPED").map((task) => task.arn);
        }, true);
      } catch (cleanup: unknown) {
        throw awsCandidateNotQuiesced(error, "activated", cleanup);
      }
      throw awsCandidateQuiesced(error);
    });
    const proof: AwsDeployProof = { promotion, ...retainedReads };
    onPromotion(proof);
    return proof;
  });
}

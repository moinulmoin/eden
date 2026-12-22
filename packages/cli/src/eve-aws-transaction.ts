import { randomUUID } from "node:crypto";

import { type AwsApi, type AwsClock, type AwsData, AwsRequestFailure, awsReadDiagnostic, beforeDeadline, isAwsAccessDenied, ownership } from "./eve-aws-api.js";
import { type AwsPreparedRuntime } from "./eve-aws-build.js";
import type { AwsConfig } from "./eve-aws-config.js";
import {
  AWS_GENERATION_ID, AWS_UUID, type AwsCandidateSummary, type AwsDeployment, awsFailure, awsResourceNames, awsTags, awsWithCleanupFailure,
  type AwsHarnessOptions, type AwsNativeIdentity, type AwsSelector,
} from "./eve-aws-contract.js";
import { discoverAwsTarget, requireAwsOwned, requireAwsRemotePins } from "./eve-aws-inspect.js";
import { awsBusy, awsCleanup, awsIndeterminate, awsMutations, awsUnrecoverableStack } from "./eve-aws-mutation.js";
import { type AwsNative, inspectAwsNative, isAwsDrained, verifyAwsRetained } from "./eve-aws-live.js";
import { readAwsSubnetCapacity, requireAwsAlbCapacity, verifyAwsCertificate } from "./eve-aws-network.js";
import { publishAwsImage } from "./eve-aws-registry.js";
import {
  type AwsServingTransport, awsCandidateNotQuiesced, awsCandidateQuiesced, awsPublicDns, awsServingFailed, awsServingTarget,
  proveAwsTask, rejectAwsFenceExit,
} from "./eve-aws-serving.js";
import {
  type AwsStack, awsArn, awsRolledBackDiagnostics, awsRollbackProof, awsUnprovedDiagnostics, isStableAwsStack,
  proveStackOwner, readAwsRequestEvents, readAwsRetainedMembers, readAwsStack,
} from "./eve-aws-stack.js";
import {
  type AwsRetainedEntry, type AwsTargetState, acquireAwsTargetLock, awsLayout, awsNetworkFingerprint, awsTargetNetwork, awsTargetStackId,
  releaseAwsTargetLock, requireAwsTargetNetwork, requireAwsTargetScope, writeAwsTargetState,
} from "./eve-aws-target.js";
import { renderAwsStackPhase, type AwsStackInput } from "./eve-aws-template.js";
import type { EveRuntimeConfig } from "./eve-runtime-config.js";
import { EveCliError } from "./eve.js";
import { AWS_JOB_OBSERVATION_MS, readAwsJobExit } from "./eve-aws-jobs.js";

const STACK_TIMEOUT = 15 * 60_000;
const DRAIN_TIMEOUT = 10 * 60_000;
// How long the activated service has to prove its sole healthy task through the load balancer, from the activation's return.
// Live starts measured 150 to 227 seconds from the image pull's end to the first admitted request (run 11), so the deadline
// sits above that range; a slower one fails as EVE_HEALTH_FAILED, whose remediation names the task, target and endpoint.
const SERVING_DEADLINE = 300_000;

const ROLLED_BACK = {
  first: "CloudFormation rolled back the first candidate update. The stack is back on its first create at desired 0 and is not serving.",
  // The one update that quiesces and replaces rolls back to the committed revision as it was: still serving at
  // desired 1 when the deploy started serving, down at desired 0 when it did not. The message comes from the
  // restored count the stack itself reports, because only that says whether the revision serves and bills — and at
  // desired 0 only the drained task network proves nothing serves. A rollback to desired 0 whose drain is not proved
  // never claims the revision stopped: it answers indeterminate, saying it may still serve and bill.
  candidate: (desired: 0 | 1) => desired === 1
    ? "CloudFormation rolled back the candidate update. The previous committed revision is restored at desired 1 and may still serve and bill."
    : "CloudFormation rolled back the candidate update. The stack is back at desired 0 and is not serving.",
  activate: "CloudFormation rolled back the activation. The stack is back on the quiesced candidate at desired 0 and is not serving.",
} as const;

const ROLLED_BACK_UNDRAINED = {
  first: "CloudFormation rolled back the first candidate update. The stack is back on its first create at desired 0, "
    + "but its task network was not proved drained: tasks may still run and bill.",
  candidate: "CloudFormation rolled back the candidate update. The stack is back at desired 0, "
    + "but its task network was not proved drained: the candidate may still serve and bill.",
  activate: "CloudFormation rolled back the activation. The stack is back on the quiesced candidate at desired 0, "
    + "but its task network was not proved drained: the candidate may still serve and bill.",
} as const;

export interface AwsRemote {
  readonly api: AwsApi;
  readonly clock: AwsClock;
  readonly serving: AwsServingTransport;
}

export async function withAwsLock<T>(
  layout: ReturnType<typeof awsLayout>, operation: "deploy" | "destroy", nonce: string, run: () => Promise<T>,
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

export function retainedEntry(member: AwsNativeIdentity): AwsRetainedEntry {
  return {
    logicalId: member.logicalId, kind: member.kind, id: member.id,
    ...(member.birth !== undefined && "createdAt" in member.birth ? { createdAt: member.birth.createdAt } : {}),
  };
}

// The members a stack delete leaves behind and billing or metadata depends on: retained storage, and the task and
// revision metadata ECS never purges. Everything else the delete removes.
export const AWS_RETAINED_KINDS = new Set(["AWS::EFS::FileSystem", "AWS::Logs::LogGroup", "AWS::ECS::TaskDefinition", "AWS::ECS::Task"]);

export function entryIdentity(entry: AwsRetainedEntry): AwsNativeIdentity {
  return {
    logicalId: entry.logicalId, kind: entry.kind, id: entry.id,
    ...(entry.createdAt === undefined ? {} : { birth: { createdAt: entry.createdAt } }),
  };
}

// Retained entries merge by resource identity; a newer creation time for the same name replaces an older one, since
// the group under the name now is the newer birth.
export function mergeAwsRetained(
  existing: readonly AwsRetainedEntry[], added: readonly AwsRetainedEntry[],
): readonly AwsRetainedEntry[] {
  const merged = new Map<string, AwsRetainedEntry>();
  for (const entry of [...existing, ...added]) {
    const key = `${entry.kind}:${entry.id}`;
    const earlier = merged.get(key);
    if (earlier === undefined || (entry.createdAt ?? "") >= (earlier.createdAt ?? "")) merged.set(key, entry);
  }
  return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// A rolled-back first create is deleted only under the identity-tag ownership proof: the discovery caller's stack
// carried it already, but a stack the create's observer reads back has never been proved, and a name alone never is.
// The members CloudFormation skipped deleting — with their creation times stamped before the delete — are written
// to the target state through `persist` before the delete goes out: an interruption of the delete then never loses
// what storage it retained. The delete's own interruption is indeterminate like any write's: the next command finds
// the same rolled-back stack and does this again.
export async function deleteAwsRolledBackCreate(
  remote: Pick<AwsRemote, "api" | "clock">, input: AwsStackInput, stack: AwsStack,
  persist: (entries: readonly AwsRetainedEntry[], stackId: string) => Promise<void>,
): Promise<readonly AwsRetainedEntry[]> {
  proveStackOwner(stack, input);
  const retained = (await readAwsRetainedMembers(remote.api.read, stack.id))
    .filter(({ kind }) => AWS_RETAINED_KINDS.has(kind)).map(retainedEntry);
  await persist(retained, stack.id);
  const mutate = awsMutations(remote.api, remote.clock);
  await mutate({
    action: "DeleteStack", timeout: STACK_TIMEOUT,
    guard: async () => {},
    send: (token) => remote.api.write("DeleteStack", { StackName: stack.id, ClientRequestToken: token }),
    observe: async () => {
      const gone = await readAwsStack(remote.api.read, input.config, input.identity, stack.id);
      if (gone === undefined || gone.status === "DELETE_COMPLETE") return { result: true };
      if (gone.status === "DELETE_IN_PROGRESS") return undefined;
      // Any other read is the predecessor state or the write still settling: it is polled to the deadline, never
      // the ownership answer. A stable read that does answer must carry the exact identity — a foreign one is the
      // real mismatch the ownership code exists for.
      if (isStableAwsStack(gone.status)) proveStackOwner(gone, input);
      return undefined;
    },
  });
  return retained;
}

// The events a rolled-back update or create left for this request's token, as diagnostics; an unproved rollback
// answers indeterminate instead, since the stack's state cannot be named. An update that rolled back to desired 0
// earns its "not serving" only from the drained task network: until the existing drain proof — every deployment
// wanting no task, every task stopped, the target group empty — reads so, the answer is indeterminate and says
// the candidate may still serve and bill.
async function awsRolledBackFailure(
  remote: Pick<AwsRemote, "api" | "clock">, input: AwsStackInput, stack: AwsStack, token: string, create: boolean,
  message: string, undrained: string, code: "EVE_AWS_CREATE_ROLLED_BACK" | "EVE_AWS_UPDATE_ROLLED_BACK",
): Promise<EveCliError> {
  const events = await readAwsRequestEvents(remote.api.read, stack.id, token);
  const proof = awsRollbackProof(events, create);
  if (proof.kind !== "rolled-back") {
    throw awsIndeterminate("AWS did not prove that this request rolled back.", awsUnprovedDiagnostics(stack.status, events));
  }
  const diagnostics = awsRolledBackDiagnostics(proof, stack.status);
  if (!create && stack.desired === 0) {
    const drained = await beforeDeadline(remote.clock, DRAIN_TIMEOUT, async () => {
      const current = await readAwsStack(remote.api.read, input.config, input.identity, stack.id);
      if (current === undefined || !isStableAwsStack(current.status) || current.desired !== 0) return undefined;
      const inspected = await inspectAwsNative(input, current, remote.api.read);
      return isAwsDrained(inspected) ? true : undefined;
    });
    if (drained === undefined) return awsIndeterminate(undrained, diagnostics);
  }
  return awsFailure(code, message, diagnostics);
}

export interface AwsDeployProof {
  readonly deployment: AwsDeployment;
  readonly retained: readonly AwsNativeIdentity[];
}

// The target state as a command writes it: the pins it started from, the live stack id when one is proved, the
// retained entries merged so far, and the deployment when serving is proved.
function targetStateOf(attempt: {
  readonly input: AwsStackInput;
  readonly databaseFingerprint: string;
  readonly network: AwsTargetState["network"];
  readonly retained: readonly AwsRetainedEntry[];
  readonly stackId: string | null;
  readonly createPending?: string;
  readonly lastDeployment?: AwsDeployment;
}): AwsTargetState {
  return {
    schemaVersion: 1, account: attempt.input.config.account, region: attempt.input.config.region,
    instance: attempt.input.identity.instance, stackName: awsResourceNames(attempt.input.identity).stack,
    stackId: attempt.stackId, ...(attempt.network === undefined ? {} : { network: attempt.network }),
    databaseFingerprint: attempt.databaseFingerprint,
    retained: attempt.retained,
    ...(attempt.createPending === undefined ? {} : { createPending: attempt.createPending }),
    ...(attempt.lastDeployment === undefined ? {} : { lastDeployment: attempt.lastDeployment }),
  };
}

// A copy of the failure with more diagnostics, for the messages a failure gains from what the command already
// knows — the paid stack it may have left behind — without changing the failure's code or text.
function awsWithDiagnostics(error: EveCliError, added: readonly { code: string; source: "aws"; message: string }[]): EveCliError {
  return new EveCliError({ code: error.code, message: error.message,
    ...(error.source === undefined ? {} : { source: error.source }),
    ...(error.remediation === undefined ? {} : { remediation: error.remediation }),
    diagnostics: [...error.diagnostics, ...added] });
}

// The ownership answer a raw AWS read failure becomes wherever the transaction must attach more to it: an access
// denial keeps its own definitive shape, and anything that is not an AWS read failure has no conversion.
function awsNormalizeReadFailure(error: unknown): EveCliError | undefined {
  if (!(error instanceof AwsRequestFailure) || isAwsAccessDenied(error.response)) return undefined;
  return awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "A required native AWS read did not prove the recorded transaction.",
    [awsReadDiagnostic(error)]);
}

// Once a first create has or may have landed, every failure carries this on every exit until deletion is proved:
// the stack exists, it can cost money even at desired 0 (load balancer, public addresses, storage), and destroy
// is the way out. Eden never deletes it for the operator.
function awsPaidStackNote(stack: string): { code: string; source: "aws"; message: string } {
  return { code: "AWS-PAID-STACK", source: "aws",
    message: `The AWS stack ${stack} exists or may exist and can incur charges while it stands. ` +
      "Destroy it with eden destroy --target aws, the same --aws-config, and the same --project, --env and --name; " +
      "until the deletion is proved, the load balancer, its public addresses and the storage can bill the account." };
}

// The update parameters of any phase, with the operation nonce set explicitly instead of carried over: the live
// nonce is what ties a committed update to this command.
export function updateParameters(parameters: readonly ({ readonly ParameterKey: string; readonly ParameterValue: string } |
  { readonly ParameterKey: string; readonly UsePreviousValue: true })[], nonce: string) {
  return parameters.map((parameter) =>
    "UsePreviousValue" in parameter && parameter.ParameterKey === "OperationNonce"
      ? { ParameterKey: "OperationNonce", ParameterValue: nonce } : parameter);
}

export async function deployAwsTransaction(
  remote: AwsRemote,
  config: AwsConfig,
  selector: AwsSelector,
  harness: AwsHarnessOptions,
  ready: AwsPreparedRuntime,
  runtimeConfig: EveRuntimeConfig,
  summary: AwsCandidateSummary,
  configuration: { readonly databaseFingerprint: string; readonly secretKeys: readonly string[] },
  entrySource: string,
  onPromotion: (proof: AwsDeployProof) => void,
): Promise<AwsDeployProof> {
  const { api, clock, serving } = remote;
  const { generationId } = summary;
  const nonce = randomUUID();
  // Each update phase carries its own nonce: the commit proof of one phase is the predecessor state of the next, and
  // a resend must tell a dropped send apart from a landed one in both. Shared nonces could not — the create and the
  // candidate both settle at desired 0 on this command, and the activation's predecessor is the candidate itself.
  const candidateNonce = randomUUID();
  const activateNonce = randomUUID();
  const secretVersion = randomUUID();
  if (!AWS_GENERATION_ID.test(generationId) || (summary.imageDigest !== undefined && summary.imageDigest !== ready.imageId)) {
    ownership("The deploy does not have the exact verified local image and release identity.");
  }
  await ready.revalidate();
  await runtimeConfig.revalidate();
  const layout = awsLayout(selector);
  // The stack this command can leave billing, as seen from outside the lock so every failure the transaction
  // throws can say it: the live one the update writes, or the name — then the exact ARN — a first create may
  // have landed under.
  const risk: { stack?: string } = {};
  const deploy = async (): Promise<AwsDeployProof> => {
    await api.assertScope();
    const discovery = await discoverAwsTarget(api.read, config, selector, harness);
    requireAwsOwned(discovery);
    // No state file means the live stack itself is the only record of the birth's database and network; both are
    // refused here — before any write — when the fingerprints the stack carries do not match this command's.
    requireAwsRemotePins(discovery, configuration.databaseFingerprint, awsNetworkFingerprint(config));
    let input = {
      ...discovery.input,
      fingerprints: { database: configuration.databaseFingerprint, network: awsNetworkFingerprint(config) },
    };
    // A completed destroy — recorded explicitly when the delete was proved — is the only start on a fresh instance.
    // Everything else — a create that never landed, an externally deleted stack — keeps the recorded instance, so
    // the retained log group of the same birth still collides and names what the operator removes.
    const freshInstance = discovery.live === undefined && discovery.state?.destroyed === true;
    if (freshInstance) {
      input = { ...input, identity: { ...input.identity, instance: randomUUID() } };
    }
    if (discovery.state !== undefined) {
      requireAwsTargetScope(discovery.state, input.config);
      // The pins guard the birth they were written for. A proved destroy ends that birth: the fresh start that
      // follows answers to its own network and database, whatever they are now.
      if (!freshInstance) {
        requireAwsTargetNetwork(discovery.state, input.config);
        if (discovery.state.databaseFingerprint !== configuration.databaseFingerprint) {
          throw awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The direct database fingerprint does not match the recorded AWS target.");
        }
      }
    }
    // The interrupted first create's own stack, found again on the rerun: its exact ARN is pinned before anything
    // can exit — the pending mark ends with the uncertainty, whatever happens to this run afterwards. Once pinned,
    // the id is never unpinned: every write after carries it.
    if (discovery.state !== undefined && discovery.state.createPending !== undefined &&
        awsTargetStackId(discovery.state) === null && discovery.live !== undefined) {
      await writeAwsTargetState(layout, targetStateOf({
        input, databaseFingerprint: discovery.state.databaseFingerprint,
        network: discovery.state.network, retained: discovery.state.retained, stackId: discovery.live.id,
        ...(discovery.state.lastDeployment === undefined ? {} : { lastDeployment: discovery.state.lastDeployment }),
      }));
    }
    let live = discovery.live;
    if (live !== undefined && live.status.endsWith("_IN_PROGRESS") && live.status !== "DELETE_IN_PROGRESS") {
      // An update, create, rollback or rollback-cleanup in progress is still settling either way; nothing may write
      // until it ends.
      throw awsBusy();
    }
    if (live !== undefined && live.status === "DELETE_IN_PROGRESS") {
      // A delete settles on its own once started. Waiting it out is read-only; afterwards the name is free.
      // Only the read's own not-found or an observed DELETE_COMPLETE ends the wait as gone. Any other failure of the
      // read retries until the deadline and fails indeterminate: a throttled or refused read is not the stack's absence.
      const gone = await beforeDeadline(clock, STACK_TIMEOUT, async () => {
        let observed: Awaited<ReturnType<typeof readAwsStack>>;
        try {
          observed = await readAwsStack(api.read, input.config, input.identity, live!.id);
        } catch {
          return undefined;
        }
        return observed === undefined || observed.status === "DELETE_COMPLETE" ? true : undefined;
      });
      if (gone === undefined) {
        throw awsIndeterminate("The exact stack's delete could not be proved within the deadline: its reads did not settle.");
      }
      live = undefined;
    }
    if (live !== undefined && !isStableAwsStack(live.status) && live.status !== "ROLLBACK_COMPLETE") {
      throw awsUnrecoverableStack(live.status);
    }
    let retained: readonly AwsRetainedEntry[] = discovery.state?.retained ?? [];
    // The stack this command can leave billing: the live one the update writes, or the name a first create may have
    // landed under — replaced by its exact ARN once CloudFormation answers. Every failure after this point says the
    // stack exists or may exist, that it can cost money, and the destroy command, until deletion is proved.
    if (live !== undefined) risk.stack = live.id;
    const mutate = awsMutations(api, clock);
    const base = { input, databaseFingerprint: configuration.databaseFingerprint, network: awsTargetNetwork(input.config) };
    // The state file is written before the first CreateStack so an interruption never leaves a stack the file does
    // not know; it is corrected again as soon as the stack's id or the deployment is proved. A create the file marks
    // pending keeps absence unprovable for a bounded window; every write after the pin lands drops the mark.
    let createPendingAt: string | undefined;
    const writeState = async (stackId: string | null, lastDeployment?: AwsDeployment) => {
      await writeAwsTargetState(layout, targetStateOf({
        ...base, retained, stackId,
        ...(stackId === null && createPendingAt !== undefined ? { createPending: createPendingAt as string } : {}),
        // A birth starting over drops the previous deployment record: only a fully proved serving deployment may be
        // recorded, and until this birth proves one there is none.
        ...(lastDeployment === undefined ? {} : { lastDeployment }),
      }));
    };
    if (live !== undefined && live.status === "ROLLBACK_COMPLETE") {
      // A rolled-back first create from an earlier interrupted command: it has no service, it cannot be updated, and
      // its storage is what the fresh create collides with. Delete it under the ownership proof and proceed. The
      // retained entries stand in the state file before the delete goes out.
      await deleteAwsRolledBackCreate(remote, input, live, async (entries, stackId) => {
        retained = mergeAwsRetained(retained, entries);
        await writeState(stackId);
      });
      live = undefined;
    }
    if (live === undefined) requireAwsAlbCapacity(await readAwsSubnetCapacity(input.config, api.read));
    const names = awsResourceNames(input.identity);
    let native: AwsNative;
    if (live !== undefined) {
      // An owned stable stack: the update path. The state file is corrected when missing or stale before any write.
      native = await inspectAwsNative(input, live, api.read);
      if (discovery.adopted || discovery.state === undefined || awsTargetStackId(discovery.state) !== live.id) {
        await writeAwsTargetState(layout, targetStateOf({
          ...base, retained, stackId: live.id,
          ...(discovery.state?.lastDeployment === undefined ? {} : { lastDeployment: discovery.state.lastDeployment }),
        }));
      }
    } else {
      // The pending mark stands in the file before the create is sent: an interrupted command whose answer never
      // arrived leaves the outcome unresolved, and no later single name miss may certify absence while it stands.
      createPendingAt = new Date(clock.now()).toISOString();
      risk.stack = names.stack;
      await writeState(null);
      const foundation = renderAwsStackPhase(input, { phase: "foundation", nonce });
      if (foundation.phase !== "foundation") ownership("The exact foundation template could not be rendered.");
      let createdArn: string | undefined;
      const created = await mutate({
        action: "CreateStack", timeout: STACK_TIMEOUT,
        guard: async () => {
          await ready.revalidate();
          await runtimeConfig.revalidate();
          if (await readAwsStack(api.read, input.config, input.identity, names.stack) !== undefined) {
            ownership("The stack name is no longer free.");
          }
        },
        send: (token) => api.write("CreateStack", {
          StackName: names.stack, ClientRequestToken: token, Parameters: foundation.parameters,
          TemplateBody: JSON.stringify(foundation.template), Tags: foundation.tags,
          StackPolicyBody: JSON.stringify(foundation.stackPolicy), Capabilities: ["CAPABILITY_NAMED_IAM"],
        }),
        observe: async (reply, token) => {
          // The acknowledged id is the pin from the first observation on: the file records it before the polling
          // continues, and every read after resolves the exact ARN, never the bare name. A create whose answer was
          // lost still reads by name — and the first owner- and nonce-verified id any read sees is pinned just the
          // same, even in CREATE_IN_PROGRESS: once known, the exact ARN is never unpinned.
          if (createdArn === undefined && reply !== undefined) {
            const stem = awsArn(input.config, "cloudformation", `stack/${names.stack}/`);
            const arn = typeof reply.StackId === "string" ? reply.StackId : "";
            if (!arn.startsWith(stem) || !AWS_UUID.test(arn.slice(stem.length))) {
              ownership("CloudFormation acknowledged the create with an id outside the exact stack's name and scope.");
            }
            createdArn = arn;
            createPendingAt = undefined;
            risk.stack = arn;
            await writeState(arn);
          }
          const stack = await readAwsStack(api.read, input.config, input.identity, createdArn ?? names.stack);
          if (stack === undefined) return undefined;
          if (createdArn === undefined && stack.nonce === nonce) {
            let own = true;
            try {
              proveStackOwner(stack, input);
            } catch {
              own = false;
            }
            if (own) {
              createdArn = stack.id;
              createPendingAt = undefined;
              risk.stack = stack.id;
              await writeState(stack.id);
            }
          }
          if (stack.status === "CREATE_IN_PROGRESS" || stack.status === "ROLLBACK_IN_PROGRESS") return undefined;
          if (stack.status === "ROLLBACK_COMPLETE") {
            const left = await deleteAwsRolledBackCreate(remote, input, stack, async (entries, stackId) => {
              retained = mergeAwsRetained(retained, entries);
              await writeState(stackId);
            });
            // The deletion is proved before the failure exists: nothing stands that can bill, so the error this
            // command throws must not say a paid stack remains.
            delete risk.stack;
            await writeState(null);
            const failure = await awsRolledBackFailure(remote, input, stack, token, true,
              "CloudFormation rolled back the first stack creation and Eden deleted the rolled-back stack under its ownership proof.",
              "", "EVE_AWS_CREATE_ROLLED_BACK");
            return { failed: new EveCliError({ code: failure.code, source: "aws", message: failure.message, remediation: failure.remediation,
              diagnostics: [...failure.diagnostics, ...left.map((member) => ({ code: "AWS-RETAINED", source: "aws" as const,
                message: `${member.logicalId} ${member.kind} ${member.id}` }))] }) };
          }
          if (!isStableAwsStack(stack.status)) {
            throw awsUnrecoverableStack(stack.status);
          }
          // Only UPDATE_COMPLETE is ambiguous; a first create reads CREATE_COMPLETE until its own update commits.
          if (stack.status !== "CREATE_COMPLETE" || stack.nonce !== nonce || stack.desired !== 0) return undefined;
          return { result: stack };
        },
      });
      await writeState(created.id);
      native = await inspectAwsNative(input, created, api.read);
    }

    const refreshNative = async (): Promise<AwsNative> => {
      const stack = await readAwsStack(api.read, input.config, input.identity, native.stack.id);
      if (stack === undefined || !isStableAwsStack(stack.status)) ownership("The exact stack changed under the deploy.");
      return inspectAwsNative(input, stack, api.read);
    };

    // The image and the runtime secret publish before the quiesce: neither touches the serving service, and the
    // candidate update they feed is the one update that both quiesces and replaces the task definitions.
    const imageDigest = await publishAwsImage(api.read, native.repository, generationId, ready.imageId, ready.pushImage, selector.projectRoot);
    await mutate({
      action: "PutSecretValue", timeout: 45_000, token: secretVersion,
      guard: async () => {
        await runtimeConfig.revalidate();
      },
      send: () => runtimeConfig.withProtectedValues((values) => api.write("PutSecretValue", {
        SecretId: native.secret.resource.id, ClientRequestToken: secretVersion, VersionStages: ["AWSCURRENT"], SecretString: JSON.stringify(values),
      })),
      resendable: async () => {
        const current = await refreshNative();
        return current.secret.current !== secretVersion && !current.secret.versions.has(secretVersion);
      },
      observe: async (reply) => {
        if (reply !== undefined && (reply.ARN !== native.secret.resource.id || reply.VersionId !== secretVersion)) {
          ownership("Secrets Manager acknowledged a different resource or version.");
        }
        const current = await refreshNative();
        return current.secret.current === secretVersion && current.secret.versions.has(secretVersion) ? { result: true } : undefined;
      },
    });

    await verifyAwsCertificate(input.config, api.read, () => clock.now());
    const candidate = renderAwsStackPhase(input, { phase: "candidate", candidate: {
      release: generationId, imageDigest, secretVersion,
      secretKeys: configuration.secretKeys, entrySource,
    } });
    if (candidate.phase !== "candidate") ownership("The exact candidate stack template could not be rendered.");
    // The one update that quiesces and replaces: DesiredCount 0 with the candidate template. A redriven deploy sends
    // it again with a fresh secret version, so the update never no-ops and the live state machine needs no memory of
    // which attempt landed.
    native = await mutate({
      action: "UpdateStack", timeout: STACK_TIMEOUT,
      guard: async () => {
        await ready.revalidate();
        await runtimeConfig.revalidate();
      },
      send: (token) => api.write("UpdateStack", {
        StackName: native.stack.id, ClientRequestToken: token, Parameters: updateParameters(candidate.parameters, candidateNonce),
        TemplateBody: JSON.stringify(candidate.template), Capabilities: ["CAPABILITY_NAMED_IAM"],
      }),
      resendable: async () => {
        const stack = await readAwsStack(api.read, input.config, input.identity, native.stack.id);
        return stack !== undefined && isStableAwsStack(stack.status) && stack.nonce !== candidateNonce;
      },
      observe: async (_reply, token) => {
        const stack = await readAwsStack(api.read, input.config, input.identity, native.stack.id);
        if (stack === undefined) ownership("The exact CloudFormation stack is missing.");
        if (stack.status === "UPDATE_IN_PROGRESS" || stack.status === "UPDATE_COMPLETE_CLEANUP_IN_PROGRESS" ||
            stack.status === "UPDATE_ROLLBACK_IN_PROGRESS" || stack.status === "UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS") return undefined;
        if (stack.status === "UPDATE_ROLLBACK_COMPLETE") {
          const firstCreate = native.ecs.serviceArn === undefined;
          return { failed: await awsRolledBackFailure(remote, input, stack, token, false,
            firstCreate ? ROLLED_BACK.first : ROLLED_BACK.candidate(stack.desired),
            firstCreate ? ROLLED_BACK_UNDRAINED.first : ROLLED_BACK_UNDRAINED.candidate, "EVE_AWS_UPDATE_ROLLED_BACK") };
        }
        if (!isStableAwsStack(stack.status)) {
          throw awsUnrecoverableStack(stack.status);
        }
        // The commit proof: the update committed, on this phase's own nonce, at the quiesced count. The foundation's
        // nonce is a different one, so a read back on the first create can never stand in for the candidate update.
        if (stack.status !== "UPDATE_COMPLETE" || stack.nonce !== candidateNonce || stack.desired !== 0) return undefined;
        return { result: await inspectAwsNative(input, stack, api.read) };
      },
    });

    // The revision this command committed, by its phase nonce and exact service definition: anything else reading
    // in the stack means a newer deploy took over, and this command stops without writing — the one gap between
    // check and send is accepted, and the docs require one deploy at a time per target.
    const ownServiceDefinition = native.ecs.definitions.ServiceDefinition;
    const awsSuperseded = () => new EveCliError({
      code: "EVE_AWS_SUPERSEDED", source: "aws",
      message: "A newer deploy took over the exact stack while this command ran; this command stopped without writing.",
      remediation: "Check the newer deploy's outcome before running anything: if it is still finishing, let it end; " +
        "to start over regardless, run eden destroy --target aws with the same AWS config and selectors, then deploy again.",
    });
    const requireNotSuperseded = async (nonce: string): Promise<void> => {
      const current = await readAwsStack(api.read, input.config, input.identity, native.stack.id);
      if (current === undefined || current.nonce !== nonce ||
          current.outputs.ServiceTaskDefinitionArn !== ownServiceDefinition) throw awsSuperseded();
    };

    // Nothing may run while the migration does: every deployment wants no task, every task stopped, the target group
    // empty. What ECS reports decides, not what the parameter asked for.
    const drained = await beforeDeadline(clock, DRAIN_TIMEOUT, async () => {
      const current = await refreshNative();
      return isAwsDrained(current) ? current : undefined;
    });
    if (drained === undefined) {
      throw awsIndeterminate("The exact task network did not drain within the deadline: a deployment still wants a task, a task is not stopped, or the target group is not empty.");
    }
    native = drained;

    const migrationDefinition = native.ecs.definitions.MigrationDefinition;
    const taskGroup = native.members.TaskSecurityGroup?.id;
    if (migrationDefinition === undefined || taskGroup === undefined) ownership("The exact stack migration definition or task network is missing.");
    const migration = await mutate({
      action: "RunTask", timeout: AWS_JOB_OBSERVATION_MS,
      guard: async () => {
        const current = await refreshNative();
        if (!isAwsDrained(current)) ownership("The exact task network is not proved stopped and drained before the migration task.");
      },
      send: (token) => api.write("RunTask", {
        cluster: native.ecs.clusterArn, taskDefinition: migrationDefinition, startedBy: token, clientToken: token,
        group: `eden-${token}`, count: 1, launchType: "FARGATE", platformVersion: "1.4.0", enableExecuteCommand: false,
        tags: Object.entries(awsTags(input.identity, "migration", generationId, input.harnessTags)).map(([key, value]) => ({ key, value })),
        networkConfiguration: { awsvpcConfiguration: { assignPublicIp: "ENABLED", subnets: [...input.config.subnets],
          securityGroups: [taskGroup, ...(input.config.dbSecurityGroup === undefined ? [] : [input.config.dbSecurityGroup])] } },
      }),
      observe: async (reply, token) => {
        const task = await readAwsJobExit(api.read, input, native.ecs.clusterArn,
          { imageDigest, release: generationId }, migrationDefinition, token, reply);
        return task === undefined ? undefined : { result: task };
      },
    });
    rejectAwsFenceExit(migration, "migration");
    if (migration.exitCode !== 0) {
      throw awsFailure("EVE_AWS_FENCE_FAILED", "The exact migration task did not succeed. Serving was not started.");
    }
    const settled = await beforeDeadline(clock, 120_000, async () => {
      const current = await refreshNative();
      return isAwsDrained(current) ? current : undefined;
    });
    if (settled === undefined) throw awsIndeterminate("The completed migration's task network did not drain within the deadline.");
    native = settled;

    // From the activation's guard until the deployment is recorded, every exit answers for the candidate. Once it is
    // proved quiesced and drained the original error returns; when the activation is unproved or the quiesce fails,
    // nothing more is changed and the answer says it may still serve and bill.
    let stage: "unsent" | "sent" | "activated" = "unsent";
    let activatedNative: AwsNative | undefined;
    const promote = async (): Promise<AwsDeployProof> => {
      native = await mutate({
        action: "UpdateStack", timeout: STACK_TIMEOUT,
        guard: async () => {
          await ready.revalidate();
          await runtimeConfig.revalidate();
          await requireNotSuperseded(candidateNonce);
          const current = await refreshNative();
          if (!isAwsDrained(current)) ownership("The exact task network is not proved stopped and drained before activation.");
          stage = "sent";
        },
        send: (token) => {
          const activate = renderAwsStackPhase(input, { phase: "activate" });
          return api.write("UpdateStack", {
            StackName: native.stack.id, ClientRequestToken: token,
            Parameters: updateParameters(activate.parameters, activateNonce), UsePreviousTemplate: true,
            Capabilities: ["CAPABILITY_NAMED_IAM"],
          });
        },
        resendable: async () => {
          const stack = await readAwsStack(api.read, input.config, input.identity, native.stack.id);
          return stack !== undefined && isStableAwsStack(stack.status) && stack.nonce !== activateNonce;
        },
        observe: async (_reply, token) => {
          const stack = await readAwsStack(api.read, input.config, input.identity, native.stack.id);
          if (stack === undefined) ownership("The exact CloudFormation stack is missing.");
          if (stack.status === "UPDATE_IN_PROGRESS" || stack.status === "UPDATE_COMPLETE_CLEANUP_IN_PROGRESS" ||
              stack.status === "UPDATE_ROLLBACK_IN_PROGRESS" || stack.status === "UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS") return undefined;
          if (stack.status === "UPDATE_ROLLBACK_COMPLETE") {
            return { failed: await awsRolledBackFailure(remote, input, stack, token, false,
              ROLLED_BACK.activate, ROLLED_BACK_UNDRAINED.activate, "EVE_AWS_UPDATE_ROLLED_BACK") };
          }
          if (!isStableAwsStack(stack.status)) {
            throw awsUnrecoverableStack(stack.status);
          }
          if (stack.status !== "UPDATE_COMPLETE" || stack.nonce !== activateNonce || stack.desired !== 1) return undefined;
          return { result: await inspectAwsNative(input, stack, api.read) };
        },
      });
      activatedNative = native;
      stage = "activated";
      const serviceDefinition = native.ecs.definitions.ServiceDefinition;
      if (serviceDefinition === undefined) ownership("The activated stack has no exact service definition.");
      const servingProof = async () => {
        const current = await refreshNative();
        const service = current.ecs.service;
        const [primary] = Array.isArray(service?.deployments) ? service.deployments as AwsData[] : [];
        const tasks = current.tasks.filter((task) => task.status !== "STOPPED");
        const [task] = tasks;
        if (current.stack.desired !== 1 || service?.stable !== true || service.desiredCount !== 1 || service.runningCount !== 1 || service.pendingCount !== 0 ||
            !Array.isArray(service.deployments) || service.deployments.length !== 1 || primary?.status !== "PRIMARY" ||
            primary.rolloutState !== "COMPLETED" || primary.taskDefinition !== serviceDefinition ||
            tasks.length !== 1 || task === undefined) return undefined;
        if (task.raw.taskDefinitionArn !== serviceDefinition) {
          ownership("A task outside the exact service definition is not stopped after activation.");
        }
        const proved = proveAwsTask(input, task.raw, current.ecs.clusterArn, {
          definition: serviceDefinition, imageDigest, release: generationId, role: "service",
        });
        if (proved.status !== "RUNNING" || proved.desired !== "RUNNING") return undefined;
        return awsServingTarget(proved, current.targets) ? { current, task: proved } : undefined;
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
      const verified = await servingProof();
      if (verified === undefined || verified.task.arn !== proved.task.arn ||
          verified.current.albDnsName !== proved.current.albDnsName ||
          !await serving.healthy(proved.current.albDnsName, input.config.hostname)) throw awsServingFailed();
      const deployment: AwsDeployment = {
        status: "deployed", origin: `https://${input.config.hostname}`, dns, stackId: verified.current.stack.id,
        taskDefinitionArn: serviceDefinition, taskArn: proved.task.arn, imageDigest,
      };
      // The deployment is recorded only now: serving is proved, so the target state may name it. A failure of this
      // write is an activated-candidate failure and quiesces like one.
      await writeState(verified.current.stack.id, deployment);
      const present = await verifyAwsRetained(api.read, retained.map(entryIdentity));
      return { deployment, retained: present };
    };
    const proof = await promote().catch(async (error: unknown) => {
      // CloudFormation's own rollback already put the candidate back at desired 0: nothing more is owed.
      if (error instanceof EveCliError && error.code === "EVE_AWS_UPDATE_ROLLED_BACK") throw error;
      // Already shaped by an inner classification.
      if (error instanceof EveCliError && error.code === "DEPLOY_INDETERMINATE" &&
          error.message.includes("may still serve and bill")) throw error;
      if (stage === "unsent") throw error;
      if (stage === "sent") throw awsCandidateNotQuiesced(error, "activation-unproved");
      const candidateNative = activatedNative;
      if (candidateNative === undefined) throw error;
      // Cleanup writes only for this command's own candidate. A newer deploy's revision — a different phase nonce
      // or another service definition — means the stack answers to it now: this command writes nothing and does not
      // claim its candidate quiesced; the original failure stands with the takeover named. When the takeover read
      // itself fails, Eden does not know whose deployment is running: nothing is written either way, the original
      // failure keeps its code, and the warning says the service may still serve and bill.
      let liveStack: Awaited<ReturnType<typeof readAwsStack>>;
      try {
        liveStack = await readAwsStack(api.read, input.config, input.identity, candidateNative.stack.id);
      } catch {
        const original = error instanceof EveCliError ? error : awsNormalizeReadFailure(error);
        if (original === undefined) throw error;
        throw awsWithDiagnostics(original, [{ code: "AWS-TAKEOVER-UNKNOWN", source: "aws",
          message: "The read that decides whether a newer deployment took over failed, so Eden does not know whose deployment "
            + "is running. The candidate's service may still serve and bill. Destroy it with eden destroy --target aws, "
            + "the same --aws-config, and the same --project, --env and --name." }]);
      }
      if (liveStack === undefined || liveStack.nonce !== activateNonce ||
          liveStack.outputs.ServiceTaskDefinitionArn !== ownServiceDefinition) {
        if (!(error instanceof EveCliError)) throw error;
        throw awsWithDiagnostics(error, [{ code: "AWS-SUPERSEDED", source: "aws",
          message: "A newer deploy took over the exact stack before the failure cleanup; this command wrote nothing more. "
            + "The candidate's service may still serve and bill under the newer revision." }]);
      }
      try {
        const current = await readAwsStack(api.read, input.config, input.identity, candidateNative.stack.id);
        if (current === undefined || !isStableAwsStack(current.status)) {
          throw awsIndeterminate("The candidate could not be quiesced while the stack is absent or still settling.");
        }
        const drainedProof = async () => {
          const stack = await readAwsStack(api.read, input.config, input.identity, candidateNative.stack.id);
          if (stack === undefined || !isStableAwsStack(stack.status) || stack.desired !== 0) return undefined;
          const inspected = await inspectAwsNative(input, stack, api.read);
          return isAwsDrained(inspected) ? true : undefined;
        };
        if (current.desired === 1) {
          await mutate({
            action: "UpdateStack", timeout: STACK_TIMEOUT,
            guard: async () => {},
            send: (token) => {
              const quiesce = renderAwsStackPhase(input, { phase: "quiesce", nonce });
              return api.write("UpdateStack", {
                StackName: candidateNative.stack.id, ClientRequestToken: token,
                Parameters: updateParameters(quiesce.parameters, nonce), UsePreviousTemplate: true,
                Capabilities: ["CAPABILITY_NAMED_IAM"],
              });
            },
            observe: async () => {
              const stack = await readAwsStack(api.read, input.config, input.identity, candidateNative.stack.id);
              if (stack === undefined || !isStableAwsStack(stack.status) || stack.desired !== 0) return undefined;
              const inspected = await inspectAwsNative(input, stack, api.read);
              return isAwsDrained(inspected) ? { result: true } : undefined;
            },
          });
        } else {
          // Already reading desired 0 is not the drained proof: the activation's task can still run, register or
          // want a replacement until ECS settles the quiesce it reports. Nothing is written; reads decide.
          const drained = await beforeDeadline(clock, DRAIN_TIMEOUT, drainedProof);
          if (drained === undefined) {
            throw awsIndeterminate("The candidate already read desired 0 but its task network did not drain within the deadline.");
          }
        }
      } catch (cleanup: unknown) {
        throw awsCandidateNotQuiesced(error, "activated", cleanup);
      }
      throw awsCandidateQuiesced(error);
    });
    onPromotion(proof);
    return proof;
  };
  try {
    return await withAwsLock(layout, "deploy", nonce, deploy);
  } catch (error: unknown) {
    // Once a first create has or may have landed — or an update existed from the start — the failure names the
    // stack, says it can cost money, and names the destroy command, on every exit until deletion is proved,
    // whatever threw and in whatever form. The failure is normalized first: a raw AWS read error becomes the
    // ownership answer it would have become downstream, so the note is never dropped with it.
    if (risk.stack === undefined) throw error;
    const failure = error instanceof EveCliError ? error : awsNormalizeReadFailure(error) ?? error;
    if (failure instanceof EveCliError && !failure.diagnostics.some(({ code }) => code === "AWS-PAID-STACK")) {
      throw awsWithDiagnostics(failure, [awsPaidStackNote(risk.stack)]);
    }
    throw failure;
  }
}

import { randomUUID } from "node:crypto";

import { AwsRequestFailure, awsReadDiagnostic, beforeDeadline, ownership } from "./eve-aws-api.js";
import type { AwsConfig } from "./eve-aws-config.js";
import { awsResourceNames, type AwsHarnessOptions, type AwsNativeIdentity, type AwsRetainedItem, type AwsSelector } from "./eve-aws-contract.js";
import { discoverAwsTarget, requireAwsOwned } from "./eve-aws-inspect.js";
import { awsBusy, awsIndeterminate, awsMutations } from "./eve-aws-mutation.js";
import { awsTaskReceipt, inspectAwsNative, isAwsDrained, verifyAwsRetained } from "./eve-aws-live.js";
import { isStableAwsStack, readAwsStack, readAwsStorageBirth } from "./eve-aws-stack.js";
import {
  awsLayout, requireAwsTargetScope, writeAwsTargetState, type AwsRetainedEntry,
} from "./eve-aws-target.js";
import {
  entryIdentity, mergeAwsRetained, retainedEntry, updateParameters, withAwsLock,
} from "./eve-aws-transaction.js";
import type { AwsRemote } from "./eve-aws-transaction.js";
import { renderAwsStackPhase } from "./eve-aws-template.js";
import { EveCliError } from "./eve.js";

const STACK_TIMEOUT = 15 * 60_000;
const DRAIN_TIMEOUT = 10 * 60_000;

export function awsRetained(
  config: AwsConfig, resources: readonly AwsNativeIdentity[], databaseFingerprint: string | undefined, command: "deploy" | "destroy",
): readonly AwsRetainedItem[] {
  return [
    ...resources.map((item) => ({
      id: item.id,
      reason: item.unverifiedName === true ? "A log group with this name exists, but Eden cannot verify it is the one Eden created."
        : item.kind === "AWS::EFS::FileSystem" ? "Encrypted session storage was retained and can still incur charges."
        : item.kind === "AWS::Logs::LogGroup" ? "The log group was retained."
          : "ECS task or inactive revision metadata was not purged.",
      ...((item.kind === "AWS::EFS::FileSystem" || item.kind === "AWS::Logs::LogGroup") &&
          item.unverifiedName !== true && item.birth !== undefined && "createdAt" in item.birth ? { createdAt: item.birth.createdAt } : {}),
    })),
    { id: config.vpc, reason: "External VPC was not modified." },
    ...config.subnets.map((id) => ({ id, reason: "External subnet was not modified." })),
    ...(config.dbSecurityGroup === undefined ? [] : [{ id: config.dbSecurityGroup, reason: "External database client security group was not modified." }]),
    { id: config.certificateArn, reason: "External certificate was not modified." },
    { id: `dns:${config.hostname}`, reason: "External DNS was not modified." },
    { id: databaseFingerprint === undefined ? "postgres:external" : `postgres:${databaseFingerprint}`, reason: command === "deploy"
      ? "Deploy ran the World schema setup on the external PostgreSQL database. Eden does not delete it."
      : "Eden does not delete the external PostgreSQL database." },
  ];
}

export interface AwsDestroyProof {
  readonly status: "destroyed" | "absent";
  /** The birth whose storage the list covers. */
  readonly birth: string;
  readonly retained: readonly AwsRetainedItem[];
}

const RETAINED_KINDS = new Set(["AWS::EFS::FileSystem", "AWS::Logs::LogGroup", "AWS::ECS::TaskDefinition", "AWS::ECS::Task"]);

export async function destroyAwsTransaction(
  remote: AwsRemote, config: AwsConfig, selector: AwsSelector, harness: AwsHarnessOptions, emit: (proof: AwsDestroyProof) => void,
): Promise<void> {
  const { api, clock } = remote;
  const layout = awsLayout(selector);
  const nonce = randomUUID();
  await withAwsLock(layout, "destroy", nonce, async () => {
    await api.assertScope();
    const discovery = await discoverAwsTarget(api.read, config, selector, harness);
    requireAwsOwned(discovery);
    const { input, state } = discovery;
    if (state !== undefined) requireAwsTargetScope(state, config);
    let live = discovery.live;
    if (live !== undefined && live.status.endsWith("_IN_PROGRESS") && live.status !== "DELETE_IN_PROGRESS") {
      throw awsBusy();
    }
    if (live !== undefined && live.status === "DELETE_IN_PROGRESS") {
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
    const mutate = awsMutations(api, clock);
    // Only a target the state file already knows is written back: an adopted target's pins were never proved, so
    // nothing is recorded for it — its retained listing is verified live for the output instead.
    const writeState = async (entries: readonly AwsRetainedEntry[], stackId: string | null) => {
      if (state === undefined) return;
      await writeAwsTargetState(layout, {
        schemaVersion: 1, account: input.config.account, region: input.config.region,
        instance: input.identity.instance, stackName: awsResourceNames(input.identity).stack,
        stackId, network: state.network,
        databaseFingerprint: state.databaseFingerprint,
        retained: entries,
        ...(state.lastDeployment === undefined ? {} : { lastDeployment: state.lastDeployment }),
      });
    };
    if (live === undefined) {
      // Nothing the name resolves to: either nothing was ever created, or the delete already completed. The retained
      // list is what the fresh reads still find.
      const verified = await verifyAwsRetained(api.read, (state?.retained ?? []).map(entryIdentity));
      const entries: readonly AwsRetainedEntry[] = verified.map((item) => ({
        logicalId: item.logicalId, kind: item.kind, id: item.id,
        ...(item.birth !== undefined && "createdAt" in item.birth ? { createdAt: item.birth.createdAt } : {}),
      }));
      await writeState(entries, null);
      emit({ status: "absent", birth: input.identity.instance,
        retained: awsRetained(config, verified, state?.databaseFingerprint, "destroy") });
      return;
    }
    if (!isStableAwsStack(live.status) && live.status !== "ROLLBACK_COMPLETE") {
      throw awsIndeterminate(`The exact stack is in ${live.status}, which Eden cannot continue or recover.`,
        [{ code: "AWS-STACK-STATUS", source: "aws", message: live.status }]);
    }
    // Quiesce whatever the service still wants, then prove the network drained: no task, no target, no deployment
    // wanting one. A rolled-back first create has no service, so there is nothing to quiesce.
    const foundationOnly = live.status === "ROLLBACK_COMPLETE" || live.outputs.ServiceArn === undefined;
    if (!foundationOnly && live.desired === 1) {
      await mutate({
        action: "UpdateStack", timeout: STACK_TIMEOUT,
        guard: async () => {},
        send: (token) => {
          const quiesce = renderAwsStackPhase(input, { phase: "quiesce", nonce });
          return api.write("UpdateStack", {
            StackName: live!.id, ClientRequestToken: token,
            Parameters: updateParameters(quiesce.parameters, nonce), UsePreviousTemplate: true,
            Capabilities: ["CAPABILITY_NAMED_IAM"],
          });
        },
        resendable: async () => {
          const stack = await readAwsStack(api.read, input.config, input.identity, live!.id);
          return stack !== undefined && isStableAwsStack(stack.status) && stack.nonce !== nonce;
        },
        observe: async () => {
          const stack = await readAwsStack(api.read, input.config, input.identity, live!.id);
          if (stack === undefined || !isStableAwsStack(stack.status) || stack.desired !== 0) return undefined;
          return { result: stack };
        },
      });
    }
    const drained = foundationOnly ? await inspectAwsNative(input, live, api.read)
      : await beforeDeadline(clock, DRAIN_TIMEOUT, async () => {
        const stack = await readAwsStack(api.read, input.config, input.identity, live!.id);
        if (stack === undefined || !isStableAwsStack(stack.status)) ownership("The exact stack changed under the destroy.");
        const current = await inspectAwsNative(input, stack, api.read);
        return isAwsDrained(current) ? current : undefined;
      });
    if (drained === undefined) {
      throw awsIndeterminate("The exact task network did not drain within the deadline: a deployment still wants a task, a task is not stopped, or the target group is not empty.");
    }
    if (!isAwsDrained(drained) && !foundationOnly) ownership("The exact AWS task network is not safe to destroy.");
    // Retained storage is stamped with its creation time while it is still the exact stack member: a same-name
    // replacement the operator creates after the delete then reads as a different group, never as Eden's own.
    const storage = await Promise.all(drained.resources.map(async (resource) => {
      if (resource.kind !== "AWS::EFS::FileSystem" && resource.kind !== "AWS::Logs::LogGroup") return resource;
      const birth = resource.birth ?? await readAwsStorageBirth(api.read, resource);
      return birth === undefined ? resource : { ...resource, birth };
    }));
    const stopped = awsTaskReceipt(drained);
    const inventory = [...storage, ...stopped];
    const deletedRetained = inventory.filter(({ kind }) => RETAINED_KINDS.has(kind)).map(retainedEntry);
    // The stamped retained entries are written before the delete goes out, with the stack id still recorded: an
    // interruption anywhere after this never loses what storage the delete retained, and the rerun re-reads it.
    await writeState(mergeAwsRetained(state?.retained ?? [], deletedRetained), live.id);
    await mutate({
      action: "DeleteStack", timeout: STACK_TIMEOUT,
      guard: async () => {
        const stack = await readAwsStack(api.read, input.config, input.identity, live!.id);
        if (stack === undefined) ownership("The exact CloudFormation stack is already gone.");
      },
      send: (token) => api.write("DeleteStack", { StackName: live!.id, ClientRequestToken: token }),
      observe: async () => {
        // CloudFormation's DELETE_COMPLETE on the exact stack is the authoritative deletion proof: the service only
        // reports it after every resource handler confirmed its deletion, and Retain members are in the tombstone list,
        // not claimed gone.
        const byId = await readAwsStack(api.read, input.config, input.identity, live!.id).catch((error: unknown) => {
          throw error;
        });
        if (byId === undefined || byId.status === "DELETE_COMPLETE") return { result: true };
        if (byId.status === "DELETE_IN_PROGRESS") return undefined;
        ownership("The exact stack delete did not settle.");
      },
    });
    // The tombstone write comes before the verification reads: once the delete is proved the state must already say
    // the stack is gone, so a failure afterwards never repeats the delete.
    const merged = mergeAwsRetained(state?.retained ?? [], deletedRetained);
    await writeState(merged, null);
    const verified = await verifyAwsRetained(api.read, merged.map(entryIdentity)).catch((error: unknown) => {
      if (error instanceof EveCliError) throw error;
      if (error instanceof AwsRequestFailure) {
        throw new EveCliError({
          code: "EVE_DESTROY_ABSENCE_UNPROVEN", source: "aws",
          message: "AWS did not prove the retained storage listing after the proved delete.",
          remediation: "Run destroy with the same AWS config and selectors again: the stack is already deleted and the rerun only re-reads the retained listing.",
          diagnostics: [awsReadDiagnostic(error)],
        });
      }
      throw error;
    });
    emit({ status: "destroyed", birth: input.identity.instance,
      retained: awsRetained(config, verified, state?.databaseFingerprint, "destroy") });
  });
}

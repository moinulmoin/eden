import { randomUUID } from "node:crypto";

import { AwsRequestFailure, awsReadDiagnostic, beforeDeadline, ownership } from "./eve-aws-api.js";
import type { AwsConfig } from "./eve-aws-config.js";
import { awsResourceNames, type AwsHarnessOptions, type AwsNativeIdentity, type AwsRetainedItem, type AwsSelector } from "./eve-aws-contract.js";
import { discoverAwsTarget, requireAwsOwned } from "./eve-aws-inspect.js";
import { awsBusy, awsIndeterminate, awsMutations, awsUnrecoverableStack } from "./eve-aws-mutation.js";
import { awsTaskReceipt, inspectAwsNative, isAwsDrained, verifyAwsRetained } from "./eve-aws-live.js";
import { isStableAwsStack, proveStackOwner, readAwsRetainedMembers, readAwsStack } from "./eve-aws-stack.js";
import {
  awsLayout, requireAwsTargetScope, writeAwsTargetState,
  type AwsRetainedEntry, type AwsTargetNetwork,
} from "./eve-aws-target.js";
import {
  AWS_RETAINED_KINDS, deleteAwsRolledBackCreate, entryIdentity, mergeAwsRetained, retainedEntry, updateParameters, withAwsLock,
} from "./eve-aws-transaction.js";
import type { AwsRemote } from "./eve-aws-transaction.js";
import { renderAwsStackPhase } from "./eve-aws-template.js";
import { EveCliError } from "./eve.js";

const STACK_TIMEOUT = 15 * 60_000;
const DRAIN_TIMEOUT = 10 * 60_000;

export function awsRetained(
  network: AwsTargetNetwork | undefined, resources: readonly AwsNativeIdentity[], databaseFingerprint: string | undefined, command: "deploy" | "destroy",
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
    // The network entries exist only where the state file recorded them: nothing is ever filled in from the
    // config, so a destroy without local state never receipts values the deployment was not proved to use.
    ...(network === undefined ? [] : [
      { id: network.vpc, reason: "External VPC was not modified." },
      ...network.subnets.map((id) => ({ id, reason: "External subnet was not modified." })),
      ...(network.dbSecurityGroup === undefined ? [] : [{ id: network.dbSecurityGroup, reason: "External database client security group was not modified." }]),
      { id: network.certificateArn, reason: "External certificate was not modified." },
      { id: `dns:${network.hostname}`, reason: "External DNS was not modified." },
    ]),
    { id: databaseFingerprint === undefined ? "postgres:external" : `postgres:${databaseFingerprint}`, reason: command === "deploy"
      ? "Deploy ran the World schema setup on the external PostgreSQL database. Eden does not delete it."
      : "Eden does not delete the external PostgreSQL database." },
  ];
}

export interface AwsDestroyProof {
  readonly status: "destroyed" | "absent";
  readonly retained: readonly AwsRetainedItem[];
}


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
    // Ownership is proved in full before anything mutates: the identity pins and the harness exclusion together,
    // never a subset now and the rest after a write. Nothing in the destroy path validates the certificate — an
    // expired one never blocks cleanup.
    if (discovery.live !== undefined) proveStackOwner(discovery.live, input);
    // The interrupted first create's own stack, found again: its exact ARN is pinned before anything can exit —
    // the pending mark ends with the uncertainty, and once pinned the id is never unpinned.
    if (state !== undefined && state.createPending !== undefined && discovery.live !== undefined) {
      await writeAwsTargetState(layout, {
        schemaVersion: 1, account: input.config.account, region: input.config.region,
        instance: input.identity.instance, stackName: awsResourceNames(input.identity).stack,
        stackId: discovery.live.id,
        ...(state.network === undefined ? {} : { network: state.network }),
        databaseFingerprint: state.databaseFingerprint,
        retained: state.retained,
        ...(state.lastDeployment === undefined ? {} : { lastDeployment: state.lastDeployment }),
      });
    }
    let live = discovery.live;
    if (live !== undefined && live.status.endsWith("_IN_PROGRESS") && live.status !== "DELETE_IN_PROGRESS") {
      throw awsBusy();
    }
    // True when this command itself waited out a delete already in flight and the exact read proved it: the proof
    // is this run's own, and the tombstone it writes must say the destroy completed, not merely that nothing resolves.
    let deleteProved = false;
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
      deleteProved = true;
      live = undefined;
    }
    const mutate = awsMutations(api, clock);
    // Every delete is recorded before it goes out: the exact stack id and the stamped retained entries stand in the
    // state file first, so an interruption of the delete never loses what storage it retained. An adopted target has
    // no state file to merge into, so the write is retention-only: the pins it can prove, no database fingerprint.
    const writeState = async (entries: readonly AwsRetainedEntry[], stackId: string | null, destroyed?: true) => {
      await writeAwsTargetState(layout, {
        schemaVersion: 1, account: input.config.account, region: input.config.region,
        instance: input.identity.instance, stackName: awsResourceNames(input.identity).stack,
        stackId,
        // The recorded network or nothing: an adopted target has no proved one, and the config's values are never
        // saved for a deployment they were not read back from.
        ...(state?.network === undefined ? {} : { network: state.network }),
        databaseFingerprint: state?.databaseFingerprint ?? "",
        retained: entries,
        ...(destroyed === undefined ? {} : { destroyed }),
        ...(state?.lastDeployment === undefined ? {} : { lastDeployment: state.lastDeployment }),
      });
    };
    // The receipt names what the deployment was built on, which only the state file can pin: a config edited or
    // adopted never substitutes for the network the destroyed service actually answered on, and without a recorded
    // one the external entries are left out rather than guessed.
    const receiptNetwork = state?.network;
    if (live === undefined) {
      // Nothing the pin or the name resolves to: either nothing was ever created, or the delete already completed.
      // The retained list is what the fresh reads still find. A target nothing was ever deployed to has nothing to
      // record; anything else is written back, and a pin whose exact read proved it gone records the destroy.
      // While the create-pending mark stands with no pinned id, the first create's answer is unresolved and never
      // ages into certainty: the name read alone can miss a stack CloudFormation has already created, and no number
      // of misses over any time certifies absence. Both ways out are printed: the deploy rerun reconciles and pins,
      // or the operator checks by hand and removes the file.
      if (state?.createPending !== undefined) {
        const describe = `aws cloudformation describe-stacks --stack-name ${awsResourceNames(input.identity).stack} --region ${input.config.region}`;
        throw new EveCliError({
          code: "DEPLOY_INDETERMINATE", source: "aws",
          message: "The target's first create was interrupted with its outcome unresolved: the stack may exist without the name read seeing it, so absence cannot be certified.",
          remediation: "Run eden deploy --target aws with the same AWS config and selectors: it finds or creates the stack and pins its id. " +
            `Or check with \`${describe}\` and, if the stack is not there, remove ${layout.targetRoot}/target.json and run destroy again.`,
        });
      }
      const verified = await verifyAwsRetained(api.read, (state?.retained ?? []).map(entryIdentity));
      const entries: readonly AwsRetainedEntry[] = verified.map((item) => ({
        logicalId: item.logicalId, kind: item.kind, id: item.id,
        ...(item.birth !== undefined && "createdAt" in item.birth ? { createdAt: item.birth.createdAt } : {}),
      }));
      if (state !== undefined) {
        await writeState(entries, null,
          discovery.pinProvedGone || deleteProved || state.destroyed === true ? true : undefined);
      }
      emit({ status: "absent",
        retained: awsRetained(receiptNetwork, verified, state?.databaseFingerprint, "destroy") });
      return;
    }
    if (!isStableAwsStack(live.status) && live.status !== "ROLLBACK_COMPLETE") {
      throw awsUnrecoverableStack(live.status);
    }
    let retained: readonly AwsRetainedEntry[] = state?.retained ?? [];
    if (live.status === "ROLLBACK_COMPLETE") {
      // A rolled-back first create an interrupted deploy left behind: it has no service, nothing quiesces or drains,
      // and its DELETE_SKIPPED members are the retained inventory the shared reader stamps before the delete.
      await deleteAwsRolledBackCreate(remote, input, live, async (entries, stackId) => {
        retained = mergeAwsRetained(retained, entries);
        await writeState(retained, stackId);
      });
    } else {
      // Quiesce whatever the service still wants, then prove the network drained: no task, no target, no deployment
      // wanting one.
      const foundationOnly = live.outputs.ServiceArn === undefined;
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
      // The same inventory reader a rolled-back create deletes through stamps the retained members with their
      // creation times while they are still the exact stack's: a same-name replacement the operator creates after
      // the delete then reads as a different group, never as Eden's own. The entries are written before the delete
      // goes out, with the stack id still recorded: an interruption anywhere after this never loses what storage
      // the delete retained, and the rerun re-reads it.
      const members = await readAwsRetainedMembers(api.read, live.id);
      const inventory = [...members, ...awsTaskReceipt(drained)];
      const deletedRetained = inventory.filter(({ kind }) => AWS_RETAINED_KINDS.has(kind)).map(retainedEntry);
      retained = mergeAwsRetained(retained, deletedRetained);
      await writeState(retained, live.id);
      await mutate({
        action: "DeleteStack", timeout: STACK_TIMEOUT,
        guard: async () => {
          const stack = await readAwsStack(api.read, input.config, input.identity, live!.id);
          if (stack === undefined) ownership("The exact CloudFormation stack is already gone.");
        },
        send: (token) => api.write("DeleteStack", { StackName: live!.id, ClientRequestToken: token }),
        observe: async () => {
          // CloudFormation's DELETE_COMPLETE on the exact stack is the authoritative deletion proof: the service only
          // reports it after every resource handler confirmed its deletion, and Retain members are in the tombstone
          // list, not claimed gone. Any other read is the predecessor state or the write still settling, polled to
          // the deadline — never the ownership answer. A stable read that does answer must carry the exact identity:
          // a foreign one is the real mismatch the ownership code exists for.
          const byId = await readAwsStack(api.read, input.config, input.identity, live!.id);
          if (byId === undefined || byId.status === "DELETE_COMPLETE") return { result: true };
          if (byId.status === "DELETE_IN_PROGRESS") return undefined;
          if (isStableAwsStack(byId.status)) proveStackOwner(byId, input);
          return undefined;
        },
      });
    }
    // The tombstone write comes before the verification reads: once the delete is proved the state must already say
    // the stack is gone, so a failure afterwards never repeats the delete. The destroy is recorded explicitly: the
    // next deploy starts fresh, whatever the network and database are now.
    await writeState(retained, null, true);
    const verified = await verifyAwsRetained(api.read, retained.map(entryIdentity)).catch((error: unknown) => {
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
    emit({ status: "destroyed",
      retained: awsRetained(receiptNetwork, verified, state?.databaseFingerprint, "destroy") });
  });
}

import { randomUUID } from "node:crypto";

import { AwsRequestFailure, awsCanonical, awsReadDiagnostic, ownership } from "./eve-aws-api.js";
import type { AwsConfig } from "./eve-aws-config.js";
import { awsStackName, type AwsHarnessOptions, type AwsRetainedItem, type AwsSelector } from "./eve-aws-contract.js";
import {
  awsBirthHistory, awsKnownImages, awsLatestVersion, awsTaskResolver, inspectAwsTarget, readAwsTarget, requireAwsVersions,
} from "./eve-aws-inspect.js";
import { awsIndeterminate } from "./eve-aws-mutation.js";
import { awsTaskReceipt, isAwsDrained } from "./eve-aws-native.js";
import {
  awsDeletionInventory, awsKnownStackIds, awsRecordedDeletion, proveAwsDeleted, proveAwsRefusedFoundation, readAwsRolledBackRetained,
  reconcileAwsTarget,
} from "./eve-aws-reconcile.js";
import { readAwsImages, untagAwsImage } from "./eve-aws-registry.js";
import { readAwsStack } from "./eve-aws-stack.js";
import {
  type AwsIntent, type AwsNativeIdentity, awsLayout, openAwsJournal,
} from "./eve-aws-state.js";
import { renderAwsStackPhase } from "./eve-aws-template.js";
import { type AwsRemote, awsIntentBase, awsStackOperation, withAwsLock } from "./eve-aws-transaction.js";
import { EveCliError } from "./eve.js";

export function awsRetained(
  config: AwsConfig, resources: readonly AwsNativeIdentity[], databaseFingerprint: string | undefined, command: "deploy" | "destroy",
  unverified: readonly AwsNativeIdentity[] = [],
): readonly AwsRetainedItem[] {
  const reason = (item: AwsNativeIdentity) =>
    item.kind === "AWS::EFS::FileSystem" ? "Encrypted session storage was retained and can still incur charges."
      : item.kind === "AWS::Logs::LogGroup" ? "The log group was retained."
        : "ECS task or inactive revision metadata was not purged.";
  const createdAt = (item: AwsNativeIdentity) =>
    (item.kind === "AWS::EFS::FileSystem" || item.kind === "AWS::Logs::LogGroup") && item.birth !== undefined && "createdAt" in item.birth
      ? { createdAt: item.birth.createdAt } : {};
  return [
    ...resources.map((item) => ({ id: item.id, reason: reason(item), ...createdAt(item) })),
    ...unverified.map((item) => ({
      id: item.id,
      reason: `${reason(item)} Its existence could not be read, so it is listed from the journal, not from a fresh read.`,
      ...createdAt(item),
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
  /** The birth whose storage the list covers, with every rolled-back first create; an earlier destroyed birth's is not listed again. */
  readonly birth: string;
  readonly retained: readonly AwsRetainedItem[];
  /** Resources holding a rolled-back attempt's name or instance tag that are not proved to be this target's. */
  readonly foreign: readonly AwsNativeIdentity[];
  /** Retained members of rolled-back attempts the reads could not verify: listed from the journal, never as absent. */
  readonly unverified: readonly AwsNativeIdentity[];
}

export async function destroyAwsTransaction(
  remote: AwsRemote, config: AwsConfig, selector: AwsSelector, harness: AwsHarnessOptions, emit: (proof: AwsDestroyProof) => void,
): Promise<void> {
  const { api, clock } = remote;
  const layout = awsLayout(selector);
  const nonce = randomUUID();
  await withAwsLock(layout, "destroy", nonce, async () => {
    await api.assertScope();
    const recovered = await reconcileAwsTarget(api, clock, await readAwsTarget(api, config, selector, harness));
    const { history, input } = recovered;
    const tip = history.generations[0];
    const chain = awsBirthHistory(history);
    const deployed = chain.find(({ intent }) => intent.operation === "deploy")?.intent;
    // The storage every rolled-back first create retained, read now, whatever followed it: listed until a read shows it gone.
    // The live or tombstoned stack's own members are known from the history and left to their own listing.
    const reads = await readAwsRolledBackRetained(api.read, input, history.rolledBackCreates,
      new Set([...awsKnownStackIds(history), ...(recovered.active === undefined ? [] : [recovered.active.native.stack.id])]),
      recovered.pins);
    // Every first create after the latest generation that CloudFormation refused, or rolled back and Eden deleted under the
    // ownership proof, is proved too. A rolled-back create, and a refused create whose retry under the same pinned instance
    // rolled back, hold the log group name and the file system the rollback retained; every other name is read.
    const refused = history.refusedFoundations.filter(({ intent }) =>
      awsCanonical({ scope: intent.scope, network: intent.network }) === awsCanonical(recovered.pins));
    if (tip === undefined && refused.length === 0) {
      ownership("AWS destroy needs a contained deployment intent, proved absent create or verified tombstone.");
    }
    const rolledBackInstances = new Set(history.refusedFoundations
      .filter(({ notLanded }) => notLanded.fields.rolledBackCreate === true).map(({ intent }) => intent.instance));
    const notLanded = refused.filter(({ notLanded }) => notLanded.fields.rolledBackCreate !== true);
    for (const attempt of refused) {
      await proveAwsRefusedFoundation(api.read, input, attempt.intent, attempt.notLanded, undefined,
        rolledBackInstances.has(attempt.intent.instance) ? attempt.intent.instance : undefined);
    }
    const refusedDeploy = notLanded.map(({ intent }) => intent).find((intent) => intent.operation === "deploy");
    const refusedFingerprint = refusedDeploy?.operation === "deploy" ? refusedDeploy.databaseFingerprint : undefined;
    if (tip === undefined) {
      if (await readAwsStack(api.read, config, selector, awsStackName(selector)) !== undefined) ownership("The AWS stack name is in use.");
      emit({ status: "absent", birth: input.identity.instance, retained: awsRetained(config, reads.retained, refusedFingerprint, "destroy", reads.unverified),
        foreign: reads.foreign, unverified: reads.unverified });
      return;
    }
    if (tip?.tombstone !== undefined) {
      const { intent, receipts } = tip;
      const request = receipts.find(({ phase }) => phase === "delete");
      if (request === undefined || request.fields.stackId !== intent.stackId) throw awsIndeterminate();
      const tombstone = awsRecordedDeletion(tip, chain, request);
      // The tombstone is settled proof, so this is a survey: a retained member a fresh read proves absent is dropped,
      // and the answer lists what still exists — never the journal's recording as if it were a fresh read.
      const proved = await proveAwsDeleted(api.read, input, intent, request.requestToken, tombstone, undefined, true);
      if (typeof proved !== "object") {
        ownership("The AWS tombstone does not have fresh exact deletion and native absence evidence.");
      }
      const survivors = proved;
      emit({ status: "absent", birth: intent.instance, retained: awsRetained(config, [...survivors, ...reads.retained],
        deployed?.operation === "deploy" ? deployed.databaseFingerprint : undefined, "destroy", reads.unverified),
        foreign: reads.foreign, unverified: reads.unverified });
      return;
    }
    if (deployed?.operation !== "deploy") ownership("AWS destroy needs a contained deployment intent or a verified tombstone.");
    const inspected = recovered.active === undefined ? await inspectAwsTarget(api.read, recovered) : recovered;
    const { active } = inspected;
    if (active === undefined) ownership("The exact AWS stack has no live ownership proof.");
    const generationId = `aws-${randomUUID()}`;
    const intent: AwsIntent = {
      ...awsIntentBase(inspected, generationId, nonce, active.native.digest),
      operation: "destroy", stackId: active.native.stack.id,
    };
    const journal = await openAwsJournal(layout, intent, "start");
    const operation = awsStackOperation(remote, input, journal, intent, inspected.history.current?.pointer);
    const resolver = awsTaskResolver(chain);
    const { known, removed } = awsKnownImages(chain);
    const version = awsLatestVersion(chain);
    const drained = await operation.change(renderAwsStackPhase(input, { phase: "quiesce", nonce }), active.native, resolver, async () => {
      const current = await operation.refresh(active.native, resolver, active.taskArns);
      await readAwsImages(api.read, current.repository, known, removed);
      requireAwsVersions(current, chain, version);
      return current.tasks.filter((task) => task.status !== "STOPPED" || active.taskArns.includes(task.arn))
        .map((task) => task.arn);
    }, true);
    const stopped = awsTaskReceipt(drained);
    const proveEmptyNetwork = async () => {
      const current = await operation.refresh(drained, resolver, stopped.map(({ id }) => id));
      if (!isAwsDrained(current)) ownership("The exact AWS task network is not safe to destroy.");
      requireAwsVersions(current, chain, version);
      return current;
    };
    const observed = await readAwsImages(api.read, drained.repository, known, removed);
    const untag = operation.registryMutation("untag", async () => {
      const current = await proveEmptyNetwork();
      await readAwsImages(api.read, current.repository, known, removed);
    });
    for (const [tag, image] of observed) {
      await untagAwsImage(api.read, untag, drained.repository, tag, image.digest, image.configDigest);
      removed.set(tag, image);
    }
    const resources = [...drained.resources, ...stopped];
    const tombstone = awsDeletionInventory(resources, chain);
    await operation.mutate({
      phase: "delete", action: "DeleteStack", timeout: 15 * 60_000,
      fields: { stackId: intent.stackId, templateDigest: drained.digest, desiredCount: 0, resources },
      guard: async () => {
        const current = await proveEmptyNetwork();
        if ((await readAwsImages(api.read, current.repository, known, removed)).size !== 0) {
          ownership("The exact ECR repository cannot be emptied by deleting unproved manifests.");
        }
      },
      send: (token) => api.write("DeleteStack", {
        StackName: intent.stackId, ClientRequestToken: token,
        ...(config.cfnRoleArn === undefined ? {} : { RoleARN: config.cfnRoleArn }),
      }),
      observe: async (_reply, token) => {
        try {
          return await proveAwsDeleted(api.read, input, intent, token, tombstone) ? { result: true } : undefined;
        } catch (error: unknown) {
          if (error instanceof EveCliError && (error.code === "EVE_DEPLOY_BUSY" || error.code === "EVE_AWS_SCOPE_MISMATCH")) throw error;
          // The read that could not confirm absence stays named: only the code and message change.
          throw new EveCliError({
            code: "EVE_DESTROY_ABSENCE_UNPROVEN", source: "aws",
            message: "AWS did not prove the exact deletion and native resource absence after the delete request.",
            remediation: "Keep AWS CURRENT and the delete journal. Run destroy with the same AWS config and selectors to reconcile exact absence.",
            diagnostics: error instanceof EveCliError ? error.diagnostics
              : error instanceof AwsRequestFailure ? [awsReadDiagnostic(error)] : [],
          });
        }
      },
    });
    await journal.tombstone(tombstone, inspected.history.current?.pointer);
    emit({ status: "destroyed", birth: intent.instance,
      retained: awsRetained(config, [...tombstone.retained, ...reads.retained], deployed.databaseFingerprint, "destroy", reads.unverified),
      foreign: reads.foreign, unverified: reads.unverified });
  });
}

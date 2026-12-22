import { randomUUID } from "node:crypto";

import { ownership, type AwsRead } from "./eve-aws-api.js";
import type { AwsConfig } from "./eve-aws-config.js";
import { AWS_UUID, awsFailure, awsStackName, awsTags, type AwsHarnessOptions, type AwsSelector } from "./eve-aws-contract.js";
import { readAwsStack, sameTags, type AwsStack } from "./eve-aws-stack.js";
import {
  type AwsTargetState, awsLayout, awsTargetIdentity, awsTargetStackId, readAwsTargetState,
} from "./eve-aws-target.js";
import type { AwsStackInput } from "./eve-aws-template.js";

// What a command starts from: the target state file and the live stack, and the birth identity they agree on.
// The instance is the pin everything hangs on: the instance-scoped names embed it and the stack's identity tags
// carry it, so a live stack whose tags name the recorded instance is this target's own birth, and one whose tags
// do not is foreign to it whatever its name says. When there is no state file the live tags are the only instance
// source; when there is neither, the command mints a fresh birth.

export interface AwsDiscovery {
  readonly layout: ReturnType<typeof awsLayout>;
  readonly input: AwsStackInput;
  /** The target state file's contents, when it exists and validates. */
  readonly state: AwsTargetState | undefined;
  /** The live stack the target name resolves to, when it exists. */
  readonly live: AwsStack | undefined;
  /** Whether the live stack is this birth's own, foreign to it, or there is none. */
  readonly ownership: "owned" | "foreign" | "free";
  /** True when the live stack is owned but the state file is missing: a target adopted from its identity tags. */
  readonly adopted: boolean;
  /** True when the state file pinned a stack id and its exact read proved it deleted or gone. */
  readonly pinProvedGone: boolean;
}

const IDENTITY_TAG_KEYS = ["dev.eden.manager", "dev.eden.schema", "dev.eden.provider", "dev.eden.project",
  "dev.eden.environment", "dev.eden.name", "dev.eden.instance"] as const;

export async function discoverAwsTarget(
  read: AwsRead, config: AwsConfig, selector: AwsSelector, harness: AwsHarnessOptions = {},
): Promise<AwsDiscovery> {
  const layout = awsLayout(selector);
  const state = await readAwsTargetState(layout);
  // The recorded ARN is the pin: reads resolve it first and the name only reconciles it. A name-only answer never
  // stands for the pinned stack — neither its absence nor another stack under the name — and the two answers must
  // agree before anything is declared absent, owned or writable.
  const pinned = state === undefined ? null : awsTargetStackId(state);
  const byId = pinned === null ? undefined : await readAwsStack(read, config, selector, pinned);
  // A delete already in flight is waited out by exact id downstream; its name is irrelevant until the pin is gone.
  const skipName = byId !== undefined && byId.status === "DELETE_IN_PROGRESS";
  const byName = skipName ? undefined : await readAwsStack(read, config, selector, awsStackName(selector));
  const pinGone = pinned !== null && (byId === undefined || byId.status === "DELETE_COMPLETE");
  if (!skipName && byId !== undefined && !pinGone && (byName === undefined || byName.id !== byId.id)) {
    ownership("The pinned AWS stack id reads live while the target name does not resolve to it; nothing was written.");
  }
  if (pinGone && byName !== undefined) {
    ownership("The pinned AWS stack id is gone while the target name resolves to another stack; nothing was written.");
  }
  const live = pinGone ? undefined : pinned === null ? byName : byId;
  const tags = live?.tags ?? {};
  const taggedInstance = tags["dev.eden.instance"];
  const pins = (instance: string) => awsTags(awsTargetIdentity(selector, instance), "stack", undefined, harness.harnessTags);
  let instance: string;
  let ownership_: AwsDiscovery["ownership"];
  let adopted = false;
  if (live === undefined) {
    instance = state?.instance ?? randomUUID();
    ownership_ = "free";
  } else if (state !== undefined) {
    instance = state.instance;
    ownership_ = sameTags(tags, pins(instance)) ? "owned" : "foreign";
  } else if (typeof taggedInstance === "string" && AWS_UUID.test(taggedInstance) && sameTags(tags, pins(taggedInstance))) {
    instance = taggedInstance;
    ownership_ = "owned";
    adopted = true;
  } else if (IDENTITY_TAG_KEYS.some((key) => tags[key] !== undefined)) {
    instance = randomUUID();
    ownership_ = "foreign";
  } else {
    instance = randomUUID();
    ownership_ = "foreign";
  }
  const input: AwsStackInput = { config, identity: awsTargetIdentity(selector, instance),
    ...(harness.harnessTags === undefined ? {} : { harnessTags: harness.harnessTags }) };
  return { layout, input, state, live, ownership: ownership_, adopted, pinProvedGone: pinGone };
}

export function requireAwsOwned(discovery: AwsDiscovery): void {
  if (discovery.ownership === "foreign") {
    ownership("The AWS stack name is held by a stack without this target's pinned identity; nothing was written.");
  }
}

// The fingerprints the stack itself carries, compared when there is no state file to pin them: a deploy without
// local state must never adopt a stack built for another database or network. A stack without the stamps is
// unprovable and refused outright — nothing has shipped without them, so no adoption path exists. Destroy never
// calls this: it does not write a database or network, and its ownership proof is the identity tags alone.
export function requireAwsRemotePins(
  discovery: AwsDiscovery, databaseFingerprint: string, networkFingerprint: string,
): void {
  if (discovery.state !== undefined || discovery.live === undefined) return;
  if (discovery.live.tags["dev.eden.database"] === undefined || discovery.live.tags["dev.eden.network"] === undefined) {
    ownership("The exact AWS stack carries no database or network fingerprint; without a state file its birth cannot be proved.");
  }
  if (discovery.live.tags["dev.eden.database"] !== databaseFingerprint) {
    throw awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The direct database does not match the fingerprint the exact AWS stack carries.");
  }
  if (discovery.live.tags["dev.eden.network"] !== networkFingerprint) {
    throw awsFailure("EVE_AWS_CONFIG_INVALID", "The AWS config does not match the network fingerprint the exact AWS stack carries.");
  }
}

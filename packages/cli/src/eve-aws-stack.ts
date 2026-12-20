import { AwsRequestFailure, type AwsRead, inventoryPages, ownership, pages, rows } from "./eve-aws-api.js";
import type { EveCliDiagnostic } from "./eve.js";
import { awsPartition, type AwsConfig } from "./eve-aws-config.js";
import { AWS_UUID, awsFailure, awsStackName, awsTags, type AwsTargetIdentity } from "./eve-aws-contract.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import type { AwsStackInput } from "./eve-aws-template.js";

export interface AwsStack {
  readonly id: string;
  readonly status: string;
  readonly nonce: string;
  readonly desired: 0 | 1;
  readonly outputs: Readonly<Record<string, string>>;
  readonly tags: Readonly<Record<string, string>>;
}

export function tagMap(value: unknown, lowerCase = false): Readonly<Record<string, string>> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const row of rows(value, true)) {
    const key = row[lowerCase ? "key" : "Key"];
    const tag = row[lowerCase ? "value" : "Value"];
    if (typeof key !== "string" || typeof tag !== "string" || Object.hasOwn(out, key)) {
      ownership("AWS returned an invalid or duplicate resource tag.");
    }
    out[key] = tag;
  }
  return out;
}

export function sameTags(actual: Readonly<Record<string, string>>, wanted: Readonly<Record<string, string>>): boolean {
  return Object.entries(wanted).every(([key, value]) => actual[key] === value);
}

function stringFields(value: unknown, name: string, item: string): Readonly<Record<string, string>> {
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const row of rows(value, true)) {
    const key = row[name];
    const text = row[item];
    if (typeof key !== "string" || typeof text !== "string" || Object.hasOwn(fields, key)) {
      ownership("CloudFormation returned incomplete or duplicate parameters or outputs.");
    }
    fields[key] = text;
  }
  return fields;
}

export function awsArn(config: AwsConfig, service: string, path: string): string {
  return `arn:${awsPartition(config.region)}:${service}:${service === "iam" ? "" : config.region}:${config.account}:${path}`;
}

export async function readAwsStack(
  read: AwsRead, config: AwsConfig, selector: Pick<AwsTargetIdentity, "environment" | "name">, identifier: string,
): Promise<AwsStack | undefined> {
  const name = awsStackName(selector);
  const reply = await read("DescribeStacks", { StackName: identifier }).catch((error: unknown) => {
    if (error instanceof AwsRequestFailure && error.says("ValidationError", `Stack with id ${identifier} does not exist`)) return undefined;
    throw error;
  });
  if (reply === undefined) return undefined;
  const stacks = rows(reply.Stacks);
  const stack = stacks[0];
  const stem = awsArn(config, "cloudformation", `stack/${name}/`);
  if (stacks.length !== 1 || reply.NextToken !== undefined || stack === undefined ||
      typeof stack.StackId !== "string" || !stack.StackId.startsWith(stem) ||
      !AWS_UUID.test(stack.StackId.slice(stem.length)) || (identifier !== name && stack.StackId !== identifier) ||
      stack.StackName !== name || typeof stack.StackStatus !== "string") {
    ownership("CloudFormation did not return the exact stack in the selected region and account.");
  }
  if (stack.RoleARN !== undefined) {
    throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "The exact stack carries a CloudFormation service role Eden never sets.");
  }
  const { OperationNonce, DesiredCount } = stringFields(stack.Parameters, "ParameterKey", "ParameterValue");
  if (typeof OperationNonce !== "string" || !AWS_UUID.test(OperationNonce) || (DesiredCount !== "0" && DesiredCount !== "1")) {
    ownership("The exact stack does not have its Eden nonce and desired-count parameters.");
  }
  const outputs = stringFields(stack.Outputs, "OutputKey", "OutputValue");
  return {
    id: stack.StackId, status: stack.StackStatus, nonce: OperationNonce, desired: DesiredCount === "0" ? 0 : 1,
    outputs, tags: tagMap(stack.Tags),
  };
}

export function proveStackOwner(stack: AwsStack, input: AwsStackInput): void {
  const expected = awsTags(input.identity, "stack", undefined, input.harnessTags);
  if (!sameTags(stack.tags, expected)) ownership("The exact stack no longer has this project's pinned identity.");
  if (input.harnessTags === undefined && Object.keys(stack.tags).some((key) => key.startsWith("dev.eden.harness."))) {
    ownership("A harness stack cannot be operated as a product target.");
  }
}

// A stack on a committed template that no operation is changing: complete, or back on its previous template after a rollback.
export function isStableAwsStack(status: string): boolean {
  return status === "CREATE_COMPLETE" || status === "UPDATE_COMPLETE" || status === "UPDATE_ROLLBACK_COMPLETE";
}

// What a stack status that is not stable and not still working means for a create or an update. CloudFormation rolls a
// failed operation back unless rollback is disabled: the rollback ends on the previous template, or fails, or is still running.
export type AwsStackOutcome = "rolling-back" | "rolled-back" | "failed";

export function awsStackOutcome(status: string, create: boolean): AwsStackOutcome | undefined {
  if (status === (create ? "ROLLBACK_COMPLETE" : "UPDATE_ROLLBACK_COMPLETE")) return "rolled-back";
  if (status === "ROLLBACK_IN_PROGRESS" || status.endsWith("_ROLLBACK_IN_PROGRESS") ||
      status.endsWith("_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS")) return "rolling-back";
  if (status.endsWith("_FAILED")) return "failed";
  return undefined;
}

export interface AwsStackEventFailure {
  readonly logicalId: string;
  readonly type: string;
  readonly status: string;
}

const FAILED_STATUSES = ["CREATE_FAILED", "UPDATE_FAILED", "DELETE_FAILED"] as const;
const UNPROVEN_STATUSES: readonly string[] = [...FAILED_STATUSES, "UPDATE_ROLLBACK_IN_PROGRESS", "UPDATE_ROLLBACK_FAILED",
  "ROLLBACK_IN_PROGRESS", "ROLLBACK_FAILED", "DELETE_ROLLBACK_IN_PROGRESS", "DELETE_ROLLBACK_FAILED"];
const STACK_STATUS = /^[A-Z][A-Z_]{2,63}$/u;

export interface AwsRequestEvents {
  // Whether any event of the stack, a child resource's included, carries this exact request token: CloudFormation tags
  // every event an operation triggers with its token, so one is proof the request landed.
  readonly matched: boolean;
  // The stack statuses CloudFormation recorded for this exact request token, in event order.
  readonly statuses: readonly string[];
  // The resources the request left failed or still rolling back, by fixed fields: logical id, resource type and status,
  // never CloudFormation's reason text.
  readonly failures: readonly AwsStackEventFailure[];
}

export async function readAwsRequestEvents(read: AwsRead, stackId: string, token: string): Promise<AwsRequestEvents> {
  const statuses = new Set<string>();
  const failures = new Map<string, AwsStackEventFailure>();
  let matched = false;
  const found = () => ({ matched, statuses: [...statuses], failures: [...failures.values()].slice(0, 12) });
  for await (const page of inventoryPages(read, "DescribeStackEvents", { StackName: stackId }, "StackEvents")) {
    for (const event of page) {
      if (event.StackId !== stackId) continue;
      if (event.ClientRequestToken === token) matched = true;
      if (typeof event.ResourceStatus !== "string") continue;
      // Events come newest first and CloudFormation runs one operation per stack at a time: once this request's own events
      // were seen, the next stack event under another token is the boundary of the operation before it, and everything
      // older is unrelated, however many pages it fills.
      if (event.ClientRequestToken !== token) {
        if (statuses.size > 0 && event.ResourceType === "AWS::CloudFormation::Stack") return found();
        continue;
      }
      const status = event.ResourceStatus;
      if (event.ResourceType === "AWS::CloudFormation::Stack") {
        if (event.PhysicalResourceId === stackId && STACK_STATUS.test(status)) statuses.add(status);
        continue;
      }
      if (!UNPROVEN_STATUSES.includes(status) || typeof event.LogicalResourceId !== "string" ||
          !/^[A-Za-z][A-Za-z0-9]{0,254}$/u.test(event.LogicalResourceId) || typeof event.ResourceType !== "string" ||
          !/^(?:AWS|Custom)::[A-Za-z0-9:]{1,128}$/u.test(event.ResourceType)) continue;
      const failure = { logicalId: event.LogicalResourceId, type: event.ResourceType, status };
      failures.set(`${failure.logicalId}\0${failure.status}`, failure);
    }
  }
  return found();
}

// What a rolled-back first create left in place: the members CloudFormation skipped deleting, from the stack's own
// inventory, by logical id, resource type and physical id. A retained storage member carries its creation time: the
// name is not identity, and a member re-created under it later is not the member this inventory recorded.
export async function readAwsRetainedMembers(read: AwsRead, stackId: string): Promise<readonly AwsNativeIdentity[]> {
  const retained: AwsNativeIdentity[] = [];
  for (const row of await pages(read, "ListStackResources", { StackName: stackId }, "StackResourceSummaries")) {
    const { LogicalResourceId, ResourceType, PhysicalResourceId, ResourceStatus } = row;
    if (ResourceStatus !== "DELETE_SKIPPED" && ResourceStatus !== "CREATE_COMPLETE") continue;
    if (typeof LogicalResourceId !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,254}$/u.test(LogicalResourceId) ||
        typeof ResourceType !== "string" || !/^(?:AWS|Custom)::[A-Za-z0-9:]{1,128}$/u.test(ResourceType) ||
        typeof PhysicalResourceId !== "string" || !/^[\w.:/-]{1,512}$/u.test(PhysicalResourceId)) {
      ownership("The rolled-back stack returned an unreadable retained member.");
    }
    const member: AwsNativeIdentity = { logicalId: LogicalResourceId, kind: ResourceType as AwsNativeIdentity["kind"], id: PhysicalResourceId };
    const birth = ResourceType === "AWS::EFS::FileSystem" || ResourceType === "AWS::Logs::LogGroup"
      ? await readAwsStorageBirth(read, member) : undefined;
    retained.push(birth === undefined ? member : { ...member, birth });
  }
  return retained.sort((a, b) => a.logicalId.localeCompare(b.logicalId));
}

// The creation time of a retained storage member, in the form the journal compares against a later read of the same
// name. A member the operator already removed reads as absent and records no birth: the inventory still names it, and
// the next listing's own read finds nothing there either.
export async function readAwsStorageBirth(read: AwsRead, member: AwsNativeIdentity): Promise<{ readonly createdAt: string } | undefined> {
  if (member.kind === "AWS::EFS::FileSystem") {
    const reply = await read("DescribeFileSystems", { FileSystemId: member.id }).catch((error: unknown) => {
      if (error instanceof AwsRequestFailure && error.identifies("FileSystemNotFound", member.id)) return undefined;
      throw error;
    });
    if (reply === undefined) return undefined;
    const systems = rows(reply.FileSystems);
    if (systems.length === 0) return undefined;
    const creationTime = systems.length === 1 && systems[0]?.FileSystemId === member.id ? systems[0].CreationTime : undefined;
    if (!(creationTime instanceof Date)) ownership("EFS did not return the exact retained file system's creation time.");
    return { createdAt: creationTime.toISOString() };
  }
  const reply = await read("DescribeLogGroups", { logGroupNamePrefix: member.id });
  const groups = rows(reply.logGroups);
  const match = groups.filter((group) => group.logGroupName === member.id);
  if (match.length === 0) return undefined;
  const creationTime = match.length === 1 ? match[0]?.creationTime : undefined;
  if (typeof creationTime !== "number" || !Number.isSafeInteger(creationTime) || creationTime <= 0) {
    ownership("CloudWatch Logs did not return the exact retained log group's creation time.");
  }
  return { createdAt: new Date(creationTime).toISOString() };
}

export type AwsRollbackProof =
  | { readonly kind: "rolled-back"; readonly failures: readonly AwsStackEventFailure[] }
  | { readonly kind: "committed" }
  | { readonly kind: "unproved"; readonly statuses: readonly string[] };

// Whether CloudFormation's own events tie a rolled-back stack status to this exact request: the request started the
// operation, never committed it, and the stack's rollback under the same client request token completed. A status alone
// proves nothing: a stale status under a committed request, or no event for the token, is not a rollback of this request.
export function awsRollbackProof(events: AwsRequestEvents, create: boolean): AwsRollbackProof {
  const operation = create ? "CREATE" : "UPDATE";
  const statuses = new Set(events.statuses);
  if (statuses.has(`${operation}_COMPLETE`)) return { kind: "committed" };
  if (statuses.has(`${operation}_IN_PROGRESS`) && statuses.has(create ? "ROLLBACK_COMPLETE" : `${operation}_ROLLBACK_COMPLETE`)) {
    return { kind: "rolled-back", failures: events.failures.filter(({ status }) => (FAILED_STATUSES as readonly string[]).includes(status)) };
  }
  return { kind: "unproved", statuses: events.statuses };
}

export function awsRolledBackDiagnostics(proof: Extract<AwsRollbackProof, { kind: "rolled-back" }>, status: string): EveCliDiagnostic[] {
  const diagnostics = proof.failures.map((failure) => ({ code: "AWS-STACK-ROLLED-BACK", source: "aws" as const,
    message: `${failure.logicalId} ${failure.type} ${failure.status}` }));
  return diagnostics.length === 0
    ? [{ code: "AWS-STACK-ROLLED-BACK", source: "aws", message: `AWS::CloudFormation::Stack ${STACK_STATUS.test(status) ? status : "unknown"}` }]
    : diagnostics;
}

// A stack CloudFormation neither committed nor rolled back cleanly, or whose rollback is not tied to the request: its
// status, the stack events seen for the request, and the resources stuck failed or rolling back.
export function awsUnprovedDiagnostics(status: string, events: AwsRequestEvents): EveCliDiagnostic[] {
  return [
    { code: "AWS-STACK-STATUS", source: "aws", message: STACK_STATUS.test(status) ? status : "unknown" },
    ...events.statuses.map((seen) => ({ code: "AWS-STACK-EVENT", source: "aws" as const, message: seen })),
    ...events.failures.map((failure) => ({ code: "AWS-STACK-UNPROVEN", source: "aws" as const,
      message: `${failure.logicalId} ${failure.type} ${failure.status}` })),
  ];
}


export async function readAwsCommitEvents(
  read: AwsRead, stackId: string, token: string, status: "CREATE_COMPLETE" | "UPDATE_COMPLETE" | "DELETE_COMPLETE",
  refusedToken?: string,
): Promise<boolean> {
  const start = status.replace("_COMPLETE", "_IN_PROGRESS");
  let committed = false;
  for await (const page of inventoryPages(read, "DescribeStackEvents", { StackName: stackId }, "StackEvents")) {
    if (refusedToken !== undefined && page.some((event) => event.ClientRequestToken === refusedToken)) {
      ownership("CloudFormation returned a lifecycle event for the recorded refused request.");
    }
    for (const event of page) {
      if (event.StackId !== stackId || event.ClientRequestToken !== token ||
          event.ResourceType !== "AWS::CloudFormation::Stack" || event.PhysicalResourceId !== stackId) continue;
      const seen = event.ResourceStatus;
      if (typeof seen !== "string" || /(?:FAILED|ROLLBACK)/u.test(seen) || (committed && seen === status)) {
        ownership("CloudFormation returned conflicting events for the exact stack and request token.");
      }
      if (seen === start) return committed;
      if (seen === status) {
        if (refusedToken !== undefined) return true;
        committed = true;
      }
    }
  }
  return false;
}

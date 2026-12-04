import { AwsRequestFailure, type AwsRead, inventoryPages, object, ownership, pages, rows } from "./eve-aws-api.js";
import { awsPartition, type AwsConfig } from "./eve-aws-config.js";
import { AWS_UUID, awsFailure, awsStackName, awsTags, type AwsTargetIdentity } from "./eve-aws-contract.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import { awsTemplateDigest, type AwsCfnTemplate, type AwsStackInput } from "./eve-aws-template.js";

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
  if ((stack.RoleARN ?? undefined) !== config.cfnRoleArn) {
    throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "The live CloudFormation role is not the pinned role.");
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

export function isStableAwsStack(status: string): boolean {
  return status === "CREATE_COMPLETE" || status === "UPDATE_COMPLETE";
}

export async function readAwsTemplate(read: AwsRead, stackId: string, expectedDigest: string): Promise<AwsCfnTemplate> {
  const result = await read("GetTemplate", { StackName: stackId, TemplateStage: "Original" });
  try {
    if (typeof result.TemplateBody !== "string" || Buffer.byteLength(result.TemplateBody) > 51_200) throw new Error();
    const value = object(JSON.parse(result.TemplateBody));
    if (value?.AWSTemplateFormatVersion !== "2010-09-09" || object(value.Resources) === undefined) throw new Error();
    const template = value as unknown as AwsCfnTemplate;
    if (awsTemplateDigest(template) === expectedDigest) return template;
  } catch {
    return ownership("The live stack template could not be checked against the recorded digest.");
  }
  throw awsFailure("EVE_AWS_DRIFT", "The live AWS template does not match its committed digest.");
}

export async function readAwsStackMembers(
  read: AwsRead, stackId: string, template: AwsCfnTemplate,
): Promise<Readonly<Record<string, AwsNativeIdentity>>> {
  const members = await pages(read, "ListStackResources", { StackName: stackId }, "StackResourceSummaries");
  const result: Record<string, AwsNativeIdentity> = Object.create(null) as Record<string, AwsNativeIdentity>;
  for (const row of members) {
    const { LogicalResourceId: logicalId, ResourceType: kind, PhysicalResourceId: id, ResourceStatus: status } = row;
    if (typeof logicalId !== "string" || typeof kind !== "string" || typeof id !== "string" || id.length === 0 ||
        !Object.hasOwn(template.Resources, logicalId) || kind !== template.Resources[logicalId]?.Type ||
        Object.hasOwn(result, logicalId) || (status !== "CREATE_COMPLETE" && status !== "UPDATE_COMPLETE")) {
      ownership("The stack member inventory has an unknown, duplicate or uncommitted identity.");
    }
    result[logicalId] = { logicalId, kind: kind as AwsNativeIdentity["kind"], id };
  }
  if (Object.keys(result).length !== Object.keys(template.Resources).length) {
    ownership("The stack did not return every expected native member.");
  }
  return result;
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

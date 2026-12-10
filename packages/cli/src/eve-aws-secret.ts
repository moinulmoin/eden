import { AwsRequestFailure, awsBirth, awsConfiguration, type AwsRead, object, ownership, pages, rows } from "./eve-aws-api.js";
import type { AwsConfig } from "./eve-aws-config.js";
import { AWS_UUID, awsFailure, awsResourceNames, awsTags } from "./eve-aws-contract.js";
import { awsArn, sameTags, tagMap } from "./eve-aws-stack.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import type { AwsStackInput } from "./eve-aws-template.js";

export async function proveAwsSecretAbsent(read: AwsRead, config: AwsConfig, name: string, arn?: string): Promise<void> {
  const secrets = await pages(read, "ListSecrets", {
    Filters: [{ Key: "name", Values: [name] }], IncludePlannedDeletion: true,
  }, "SecretList");
  if (secrets.some((entry) => typeof entry.Name !== "string" || !entry.Name.startsWith(name) ||
      typeof entry.ARN !== "string" || !entry.ARN.startsWith(awsArn(config, "secretsmanager", `secret:${entry.Name}-`)))) {
    ownership("Secrets Manager returned an incomplete or out-of-scope absence inventory.");
  }
  if (secrets.some((entry) => entry.Name === name || entry.ARN === arn)) {
    ownership("The exact secret name or ARN is still present, including secrets scheduled for deletion.");
  }
  try {
    await read("DescribeSecret", { SecretId: arn ?? name });
  } catch (error: unknown) {
    if (error instanceof AwsRequestFailure && (error.code === "ResourceNotFoundException") &&
        (error.says(error.code, "Secrets Manager can't find the specified secret.") ||
          error.identifies(error.code, arn ?? name))) return;
    throw error;
  }
  ownership("The exact secret read did not corroborate the complete name inventory.");
}

export interface AwsSecret {
  readonly resource: AwsNativeIdentity;
  readonly versions: ReadonlyMap<string, readonly string[]>;
  readonly current?: string;
}

function stages(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || new Set(value).size !== value.length ||
      value.some((stage: unknown) => stage !== "AWSCURRENT" && stage !== "AWSPREVIOUS")) {
    throw awsFailure("EVE_AWS_DRIFT", "The exact runtime secret has an unsupported staging label.");
  }
  return [...value as string[]].sort();
}

export async function readAwsSecret(input: AwsStackInput, read: AwsRead, member: AwsNativeIdentity): Promise<AwsSecret> {
  const name = awsResourceNames(input.identity).secret;
  const stem = awsArn(input.config, "secretsmanager", `secret:${name}-`);
  if (member.logicalId !== "RuntimeSecret" || !member.id.startsWith(stem) ||
      !/^[A-Za-z0-9]{6}$/u.test(member.id.slice(stem.length))) {
    ownership("The stack runtime secret does not identify its exact native ARN.");
  }
  const secret = await read("DescribeSecret", { SecretId: member.id });
  if (secret.ARN !== member.id || secret.Name !== name || secret.DeletedDate !== undefined) {
    ownership("Secrets Manager did not return the exact available runtime secret.");
  }
  const tags = tagMap(secret.Tags);
  const expected = awsTags(input.identity, "runtime-secret", undefined, input.harnessTags);
  if (!sameTags(tags, expected)) ownership("The native runtime secret identity tags do not match the stack owner.");
  if (secret.KmsKeyId !== undefined || secret.RotationEnabled === true || secret.RotationLambdaARN !== undefined ||
      secret.OwningService !== undefined || rows(secret.ReplicationStatus, true).length !== 0 ||
      (secret.PrimaryRegion !== undefined && secret.PrimaryRegion !== input.config.region)) {
    throw awsFailure("EVE_AWS_DRIFT", "The runtime secret has an unexpected key, rotation, replica or service owner.");
  }
  const policy = await read("GetResourcePolicy", { SecretId: member.id });
  if (policy.ARN !== member.id || policy.Name !== name || policy.NextToken !== undefined) {
    ownership("The resource policy read did not identify the exact runtime secret.");
  }
  if (policy.ResourcePolicy !== undefined && policy.ResourcePolicy !== "") {
    throw awsFailure("EVE_AWS_DRIFT", "The runtime secret has an unexpected resource policy.");
  }
  const versions = new Map<string, readonly string[]>();
  const labelled = object(secret.VersionIdsToStages);
  if (secret.VersionIdsToStages !== undefined && labelled === undefined) ownership("The runtime secret version map is unreadable.");
  const inventory: typeof secret[] = [];
  const seen = new Set<string>();
  let next: string | undefined;
  for (let index = 0; index < 100; index++) {
    const page = await read("ListSecretVersionIds", { SecretId: member.id, IncludeDeprecated: true, ...(next === undefined ? {} : { NextToken: next }) });
    if (page.ARN !== member.id || page.Name !== name) ownership("A runtime secret version page has the wrong native identity.");
    inventory.push(...rows(page.Versions));
    if (page.NextToken === undefined || page.NextToken === "") {
      next = undefined;
      break;
    }
    if (typeof page.NextToken !== "string" || page.NextToken.length > 16_384 || seen.has(page.NextToken)) {
      ownership("The runtime secret version inventory has an invalid or repeated continuation token.");
    }
    next = page.NextToken;
    seen.add(next);
  }
  if (next !== undefined) ownership("The runtime secret version inventory exceeded its page bound.");
  let current: string | undefined;
  let previous: string | undefined;
  for (const entry of inventory) {
    if (typeof entry.VersionId !== "string" || !AWS_UUID.test(entry.VersionId) || versions.has(entry.VersionId)) {
      ownership("The runtime secret has an unknown or duplicated version identity.");
    }
    const labels = stages(entry.VersionStages);
    if (labels.includes("AWSCURRENT")) {
      if (current !== undefined || labels.length !== 1) ownership("The runtime secret has ambiguous current versions.");
      current = entry.VersionId;
    }
    if (labels.includes("AWSPREVIOUS")) {
      if (previous !== undefined) ownership("The runtime secret has ambiguous previous versions.");
      previous = entry.VersionId;
    }
    versions.set(entry.VersionId, labels);
  }
  if (Object.entries(labelled ?? {}).some(([id, labels]) => stages(labels).join() !== versions.get(id)?.join()) ||
      [...versions.entries()].some(([id, labels]) => labels.length !== 0 && !Object.hasOwn(labelled ?? {}, id))) {
    ownership("The runtime secret's exact version reads have not converged.");
  }
  return {
    resource: { ...member, birth: awsBirth(secret.CreatedDate), configuration: awsConfiguration({ name, tags: expected }) },
    versions, ...(current === undefined ? {} : { current }),
  };
}

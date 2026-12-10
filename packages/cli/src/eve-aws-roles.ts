import { awsCanonical, awsConfiguration, type AwsData, type AwsRead, object, ownership, pages } from "./eve-aws-api.js";
import { AWS_ROLE_ID, awsFailure, awsResourceNames, awsTags } from "./eve-aws-contract.js";
import { awsArn, sameTags, tagMap } from "./eve-aws-stack.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import type { AwsCfnTemplate, AwsStackInput } from "./eve-aws-template.js";

function policyDocument(value: unknown): AwsData {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value.startsWith("%") ? decodeURIComponent(value) : value);
    } catch {
      ownership("IAM did not return a readable policy document for the exact role.");
    }
  }
  const document = object(value);
  if (!document) ownership("An IAM policy document is incomplete.");
  return document;
}

function policyShape(value: unknown, key?: string): unknown {
  if (key === "Action" || key === "Resource" || key === "Service") {
    return (Array.isArray(value) ? [...value] : [value]).sort();
  }
  if (key === "Statement") {
    return (Array.isArray(value) ? value : [value]).map((item: unknown) => policyShape(item))
      .sort((a, b) => awsCanonical(a).localeCompare(awsCanonical(b)));
  }
  if (Array.isArray(value)) return value.map((item: unknown) => policyShape(item));
  const record = object(value);
  return record === undefined ? value : Object.fromEntries(Object.entries(record).map(([name, field]) => [name, policyShape(field, name)]));
}

function resolvePolicy(value: unknown, refs: Readonly<Record<string, string>>): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => resolvePolicy(item, refs));
  const record = object(value);
  if (record === undefined) return value;
  if (typeof record.Ref === "string" || Array.isArray(record["Fn::GetAtt"])) {
    const name = typeof record.Ref === "string" ? record.Ref : (record["Fn::GetAtt"] as string[]).join(".");
    const resolved = refs[name];
    if (resolved === undefined) ownership("An IAM policy refers to an unproved stack member.");
    return resolved;
  }
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, resolvePolicy(entry, refs)]));
}

export async function verifyAwsRoles(
  input: AwsStackInput, template: AwsCfnTemplate, members: Readonly<Record<string, AwsNativeIdentity>>, read: AwsRead,
): Promise<readonly AwsNativeIdentity[]> {
  const names = awsResourceNames(input.identity);
  const arn = (service: string, path: string) => awsArn(input.config, service, path);
  const ref = (logicalId: string) => members[logicalId]?.id ?? ownership("An IAM policy dependency is missing from the exact stack.");
  const refs = {
    "Repository.Arn": arn("ecr", `repository/${names.repository}`),
    RuntimeSecret: ref("RuntimeSecret"),
    "FileSystem.Arn": arn("elasticfilesystem", `file-system/${ref("FileSystem")}`),
    "AccessPoint.Arn": arn("elasticfilesystem", `access-point/${ref("AccessPoint")}`),
  };
  const identities: AwsNativeIdentity[] = [];
  const executionPolicies = object(template.Resources.ExecutionRole?.Properties)?.Policies;
  const executionPolicy = Array.isArray(executionPolicies) && executionPolicies.length === 1
    ? object(executionPolicies[0])?.PolicyDocument : undefined;
  for (const [logicalId, name, roleTag, policyName, expectedPolicy] of [
    ["ExecutionRole", names.executionRole, "execution-role", "eden-execution", executionPolicy],
    ["TaskRole", names.taskRole, "task-role", "eden-sessions", object(template.Resources.TaskMountPolicy?.Properties)?.PolicyDocument],
  ] as const) {
    const member = members[logicalId];
    const properties = object(template.Resources[logicalId]?.Properties);
    const expectedArn = arn("iam", `role/${name}`);
    if (member === undefined || member.id !== name || properties === undefined || expectedPolicy === undefined) {
      ownership("CloudFormation did not identify the exact IAM role and its fixed inline policy.");
    }
    const [details, inline, attached, profiles] = await Promise.all([
      read("GetRole", { RoleName: name }),
      read("ListRolePolicies", { RoleName: name, MaxItems: 100 }),
      pages(read, "ListAttachedRolePolicies", { RoleName: name }, "AttachedPolicies", "Marker"),
      pages(read, "ListInstanceProfilesForRole", { RoleName: name }, "InstanceProfiles", "Marker"),
    ]);
    const role = object(details.Role);
    if (role?.Arn !== expectedArn || role.RoleName !== name || role.Path !== "/" || typeof role.RoleId !== "string" ||
        !AWS_ROLE_ID.test(role.RoleId)) {
      ownership("IAM did not return the exact native role and birth identity.");
    }
    const tags = awsTags(input.identity, roleTag, undefined, input.harnessTags);
    if (!sameTags(tagMap(role.Tags), tags)) ownership("The native IAM role tags do not match the stack owner.");
    const boundary = object(role.PermissionsBoundary);
    const trust = policyShape(policyDocument(role.AssumeRolePolicyDocument));
    const resolvedTrust = policyShape(properties.AssumeRolePolicyDocument);
    if ((role.PermissionsBoundary !== undefined && (boundary?.PermissionsBoundaryType !== "PermissionsBoundaryPolicy" ||
        typeof boundary.PermissionsBoundaryArn !== "string")) || boundary?.PermissionsBoundaryArn !== properties.PermissionsBoundary ||
        awsCanonical(trust) !== awsCanonical(resolvedTrust) || attached.length !== 0 || profiles.length !== 0 ||
        inline.IsTruncated === true || inline.Marker !== undefined || !Array.isArray(inline.PolicyNames) ||
        inline.PolicyNames.length !== 1 || inline.PolicyNames[0] !== policyName) {
      throw awsFailure("EVE_AWS_DRIFT", "The native IAM role trust, boundary or attached policy inventory differs from the template.");
    }
    const policy = await read("GetRolePolicy", { RoleName: name, PolicyName: policyName });
    if (policy.RoleName !== name || policy.PolicyName !== policyName) ownership("IAM did not return the exact role's inline policy.");
    const current = policyShape(policyDocument(policy.PolicyDocument));
    if (awsCanonical(current) !== awsCanonical(policyShape(resolvePolicy(expectedPolicy, refs)))) {
      throw awsFailure("EVE_AWS_DRIFT", "The exact IAM inline policy differs from the committed template.");
    }
    identities.push({ ...member, birth: { roleId: role.RoleId }, configuration: awsConfiguration({ trust, boundary, current }) });
    if (logicalId === "TaskRole") {
      const mount = members.TaskMountPolicy;
      if (mount?.id !== `${policyName}|${name}`) ownership("The task mount policy is not the exact stack child of the task role.");
      identities.push({ ...mount, parentId: name, configuration: awsConfiguration(current) });
    }
  }
  return identities;
}

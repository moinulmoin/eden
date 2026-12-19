import { awsCanonical, type AwsData, type AwsEvidenceCheck, type AwsRead, object, ownership, withAwsEvidence } from "./eve-aws-api.js";
import { awsFailure, awsResourceNames, awsTags } from "./eve-aws-contract.js";
import { listAwsFamilyDefinitions, readAwsTasks, verifyAwsEcs } from "./eve-aws-ecs.js";
import { verifyAwsInfrastructure } from "./eve-aws-infrastructure.js";
import { readAwsRepository } from "./eve-aws-registry.js";
import { verifyAwsRoles } from "./eve-aws-roles.js";
import { readAwsSecret } from "./eve-aws-secret.js";
import { awsArn, type AwsStack, proveStackOwner, readAwsStackMembers, readAwsTemplate, sameTags } from "./eve-aws-stack.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import { type AwsStackInput, type AwsCfnTemplate, awsProtectedLogicalIds } from "./eve-aws-template.js";
import { type AwsTaskExpectation, proveAwsTask } from "./eve-aws-serving.js";

export type AwsTaskResolver = (task: AwsData, definitions: Readonly<Record<string, string>>) => AwsTaskExpectation;

export function compareAwsMembers(
  before: readonly AwsNativeIdentity[], after: readonly AwsNativeIdentity[], replacing = false, checking?: AwsEvidenceCheck,
): void {
  const mutable = new Set(["Service", "ServiceDefinition", "ConnectivityDefinition", "MigrationDefinition"]);
  for (const member of before) {
    if (replacing && mutable.has(member.logicalId)) continue;
    const next = after.find((item) => item.logicalId === member.logicalId);
    if (next === undefined || awsCanonical(member) !== awsCanonical(next)) {
      checking?.(`ListStackResources and native member configuration (${member.logicalId})`, member.id);
      throw awsFailure("EVE_AWS_DRIFT", "A native member's identity, birth, parent or configuration does not match the committed evidence.");
    }
  }
}

function sameSet(actual: readonly string[] | undefined, expected: readonly string[]): boolean {
  return actual !== undefined && actual.length === expected.length && new Set(actual).size === actual.length &&
    expected.every((entry) => actual.includes(entry));
}

// The protection Eden writes, read by set so the order of ids does not matter: everything allowed except Replace and Delete
// on the protected logical ids. A stack that has no Service yet also accepts the first candidate's protection, which
// protects Service too, because CloudFormation keeps the policy an update set when it rolls the update back.
function protection(policy: unknown): Set<string> | undefined {
  const statements = object(policy)?.Statement;
  const allow = object(Array.isArray(statements) ? statements[0] : undefined);
  const deny = object(Array.isArray(statements) ? statements[1] : undefined);
  if (!Array.isArray(statements) || statements.length !== 2 || allow?.Effect !== "Allow" || allow.Principal !== "*" ||
      allow.Resource !== "*" || !sameSet(Array.isArray(allow.Action) ? allow.Action.map(String) : undefined,
        ["Update:Modify", "Update:Replace", "Update:Delete"]) || deny?.Effect !== "Deny" || deny.Principal !== "*" ||
      !sameSet(Array.isArray(deny.Action) ? deny.Action.map(String) : undefined, ["Update:Replace", "Update:Delete"]) ||
      !Array.isArray(deny.Resource)) return undefined;
  const ids = deny.Resource.map(String);
  if (ids.some((id) => !/^LogicalResourceId\/[A-Za-z][A-Za-z0-9]*$/u.test(id))) return undefined;
  return new Set(ids.map((id) => id.slice("LogicalResourceId/".length)));
}

export async function verifyAwsStackPolicy(read: AwsRead, stack: AwsStack, template: AwsCfnTemplate): Promise<void> {
  const result = await read("GetStackPolicy", { StackName: stack.id });
  let policy: unknown;
  try {
    policy = typeof result.StackPolicyBody === "string" ? JSON.parse(result.StackPolicyBody) as unknown : undefined;
  } catch {
    ownership("CloudFormation returned an unreadable protection policy.");
  }
  const live = protection(policy);
  const expected = awsProtectedLogicalIds(template);
  const accepted = live !== undefined && (sameSet([...live], expected) ||
    (!expected.includes("Service") && sameSet([...live], [...expected, "Service"])));
  if (!accepted) throw awsFailure("EVE_AWS_DRIFT", "The live CloudFormation replacement protection has changed.");
}

// No registered task-definition revision beyond the committed ones: each family has exactly its committed revision ACTIVE,
// so a replacement a rollback left behind is noticed.
export async function proveAwsTaskRevisions(read: AwsRead, input: AwsStackInput, native: AwsNative): Promise<void> {
  const names = awsResourceNames(input.identity);
  const families = { ServiceDefinition: names.serviceFamily, ConnectivityDefinition: names.connectivityFamily, MigrationDefinition: names.migrationFamily };
  for (const [logicalId, family] of Object.entries(families)) {
    const active = await listAwsFamilyDefinitions(read, input.config, family, "ACTIVE");
    if (active.length !== 1 || active[0] !== native.ecs.definitions[logicalId]) {
      throw awsFailure("EVE_AWS_DRIFT", "A task definition family has a registered revision outside the committed state.");
    }
  }
}

// Proves a rolled-back update left everything on the previous committed state: the template, the protection, every member,
// the service's task definition and desired count, and no registered revision beyond the committed ones.
export async function proveAwsRolledBackUpdate(
  read: AwsRead, input: AwsStackInput, prior: AwsNative, stack: AwsStack, taskResolver: AwsTaskResolver, exactTasks: readonly string[],
): Promise<void> {
  const template = await readAwsTemplate(read, stack.id, prior.digest);
  await verifyAwsStackPolicy(read, stack, template);
  const native = await inspectAwsNative(input, stack, prior.digest, read, taskResolver, exactTasks);
  compareAwsMembers(prior.resources, native.resources, false);
  if (native.stack.desired !== prior.stack.desired) {
    throw awsFailure("EVE_AWS_DRIFT", "The rolled-back stack is not at its committed desired count.");
  }
  if (Object.hasOwn(template.Resources, "Service")) await proveAwsTaskRevisions(read, input, native);
}

export async function readAwsOwnedRepository(input: AwsStackInput, read: AwsRead, member: AwsNativeIdentity) {
  const name = awsResourceNames(input.identity).repository;
  const arn = awsArn(input.config, "ecr", `repository/${name}`);
  if (member.id !== name) ownership("The repository is not the exact stack member.");
  const repository = await readAwsRepository(read, input.config, name, arn);
  const tags = awsTags(input.identity, "repository", undefined, input.harnessTags);
  if (repository.id !== name || !sameTags(repository.tags, tags)) ownership("The native repository does not match the stack ownership.");
  return {
    name, arn, uri: repository.uri,
    resource: { ...member, birth: { createdAt: repository.createdAt }, configuration: repository.configuration },
  };
}

export async function inspectAwsNative(
  input: AwsStackInput, stack: AwsStack, digest: string, read: AwsRead, taskExpectation: AwsTaskResolver,
  exactTaskArns: readonly string[] = [], checking?: AwsEvidenceCheck, recordedMembers: readonly AwsNativeIdentity[] = [],
) {
  proveStackOwner(stack, input);
  const recordedId = (logicalId: string) => recordedMembers.find((member) => member.logicalId === logicalId)?.id;
  const template = await withAwsEvidence(readAwsTemplate(read, stack.id, digest), checking, "GetTemplate", stack.id, digest);
  await withAwsEvidence(verifyAwsStackPolicy(read, stack, template), checking, "GetStackPolicy", stack.id);
  checking?.("ListStackResources", stack.id);
  const members = await readAwsStackMembers(read, stack.id, template);
  const repositoryMember = members.Repository;
  const secretMember = members.RuntimeSecret;
  if (!repositoryMember || !secretMember) ownership("The exact stack lacks its stable repository or secret.");
  const [repository, secret, roles, ecs] = await Promise.all([
    withAwsEvidence(readAwsOwnedRepository(input, read, repositoryMember), checking,
      "DescribeRepositories/ListTagsForResource/repository policy reads", recordedId("Repository") ?? stack.id),
    withAwsEvidence(readAwsSecret(input, read, secretMember), checking,
      "DescribeSecret/GetResourcePolicy/ListSecretVersionIds", recordedId("RuntimeSecret") ?? stack.id),
    withAwsEvidence(verifyAwsRoles(input, template, members, read), checking,
      "GetRole and IAM policy inventory", recordedId("ExecutionRole") ?? stack.id, recordedId("TaskRole")),
    withAwsEvidence(verifyAwsEcs(input, stack, template, members, read), checking,
      "ECS cluster, service, task and deployment inventory", recordedId("Cluster") ?? stack.id, recordedId("Service"), ...exactTaskArns),
  ]);
  checking?.("ListTasks/DescribeTasks (exact task inventory)", ecs.clusterArn, ...exactTaskArns);
  const tasks = new Map<string, AwsData>();
  for (const task of ecs.tasks) {
    if (typeof task.taskArn !== "string" || tasks.has(task.taskArn)) ownership("The ECS task inventory is malformed or repeated.");
    tasks.set(task.taskArn, task);
  }
  if (exactTaskArns.length !== 0) {
    const exact = await readAwsTasks(read, ecs.clusterArn, [...new Set(exactTaskArns)]);
    for (const task of exact) {
      if (typeof task.taskArn !== "string" || !exactTaskArns.includes(task.taskArn)) ownership("ECS returned an unrelated exact task.");
      tasks.set(task.taskArn, task);
    }
    if (exact.length !== new Set(exactTaskArns).size) ownership("An exact recorded predecessor could not be proved in ECS.");
  }
  const proofs = [...tasks.values()].map((task) => proveAwsTask(input, task, ecs.clusterArn, taskExpectation(task, ecs.definitions)));
  const enis = proofs.flatMap((task) => task.interfaceId === undefined ? [] : [task.interfaceId]);
  const infrastructure = await verifyAwsInfrastructure(input, stack, template, members, read, [...new Set(enis)], checking, recordedId);
  const resources = [repository.resource, secret.resource, ...roles, ...ecs.resources, ...infrastructure.resources]
    .sort((a, b) => a.logicalId.localeCompare(b.logicalId));
  checking?.("ListStackResources and native member bindings", stack.id);
  if (resources.length !== Object.keys(members).length || new Set(resources.map((item) => item.logicalId)).size !== resources.length ||
      resources.some((item) => members[item.logicalId]?.kind !== item.kind || members[item.logicalId]?.id !== item.id || item.configuration === undefined)) {
    ownership("Not every exact CloudFormation resource has an independent native configuration proof.");
  }
  const outputs = {
    OperationNonce: stack.nonce,
    DesiredCount: String(stack.desired),
    RepositoryUri: repository.uri,
    RepositoryArn: repository.arn,
    ClusterArn: ecs.clusterArn,
    ExecutionRoleArn: awsArn(input.config, "iam", `role/${members.ExecutionRole?.id ?? ""}`),
    TaskRoleArn: awsArn(input.config, "iam", `role/${members.TaskRole?.id ?? ""}`),
    FileSystemId: members.FileSystem?.id,
    AccessPointId: members.AccessPoint?.id,
    LogGroupName: members.LogGroup?.id,
    RuntimeSecretArn: secret.resource.id,
    AlbDnsName: infrastructure.albDnsName,
    TargetGroupArn: members.TargetGroup?.id,
    TaskSecurityGroupId: members.TaskSecurityGroup?.id,
    ...(ecs.serviceArn === undefined ? {} : {
      ServiceArn: ecs.serviceArn, ServiceTaskDefinitionArn: ecs.definitions.ServiceDefinition,
      ConnectivityTaskDefinitionArn: ecs.definitions.ConnectivityDefinition, MigrationTaskDefinitionArn: ecs.definitions.MigrationDefinition,
    }),
  };
  checking?.("DescribeStacks (output bindings)", stack.id);
  if (awsCanonical(outputs) !== awsCanonical(stack.outputs) || Object.keys(outputs).length !== Object.keys(template.Outputs ?? {}).length) {
    ownership("The stack outputs do not match its independently proved native membership.");
  }
  const endpointKeys = new Set(proofs.filter((task) => task.service && task.privateIp !== undefined).map((task) => task.privateIp));
  checking?.("DescribeTargetHealth (registered endpoints)", members.TargetGroup?.id);
  if (infrastructure.targets.some((row) => {
    const endpoint = object(row.Target);
    return typeof endpoint?.Id !== "string" || !endpointKeys.has(endpoint.Id) || endpoint.Port !== 8080;
  })) ownership("An unknown endpoint is registered on the exact target group.");
  return { ...infrastructure, stack, digest, resources, members, repository, secret, ecs, tasks: proofs };
}

export type AwsNative = Awaited<ReturnType<typeof inspectAwsNative>>;

export function awsTaskReceipt(native: AwsNative): readonly AwsNativeIdentity[] {
  return native.tasks.map((task) => ({
    logicalId: `Task${task.arn.split("/").at(-1)!}`, kind: "AWS::ECS::Task",
    id: task.arn, parentId: native.ecs.clusterArn,
  }));
}

export function isAwsDrained(native: AwsNative): boolean {
  const service = native.ecs.service;
  return native.stack.desired === 0 && (service === undefined || service.drained === true) && native.tasks.every((task) => task.status === "STOPPED") &&
    native.attachedTaskEnis.length === 0 && native.targets.length === 0;
}

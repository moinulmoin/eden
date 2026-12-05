import { awsCanonical, type AwsData, type AwsEvidenceCheck, type AwsRead, object, ownership, withAwsEvidence } from "./eve-aws-api.js";
import { awsFailure, awsResourceNames, awsTags } from "./eve-aws-contract.js";
import { readAwsTasks, verifyAwsEcs } from "./eve-aws-ecs.js";
import { verifyAwsInfrastructure } from "./eve-aws-infrastructure.js";
import { readAwsRepository } from "./eve-aws-registry.js";
import { verifyAwsRoles } from "./eve-aws-roles.js";
import { readAwsSecret } from "./eve-aws-secret.js";
import { awsArn, type AwsStack, proveStackOwner, readAwsStackMembers, readAwsTemplate, sameTags } from "./eve-aws-stack.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import { type AwsStackInput, renderAwsStackPhase } from "./eve-aws-template.js";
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

export async function verifyAwsStackPolicy(input: AwsStackInput, read: AwsRead, stack: AwsStack): Promise<void> {
  const foundation = renderAwsStackPhase(input, { phase: "foundation", nonce: stack.nonce });
  if (foundation.phase !== "foundation") ownership("The fixed protection policy could not be rendered.");
  const result = await read("GetStackPolicy", { StackName: stack.id });
  let policy: unknown;
  try {
    policy = typeof result.StackPolicyBody === "string" ? JSON.parse(result.StackPolicyBody) as unknown : undefined;
  } catch {
    ownership("CloudFormation returned an unreadable protection policy.");
  }
  if (awsCanonical(policy) !== awsCanonical(foundation.stackPolicy)) {
    throw awsFailure("EVE_AWS_DRIFT", "The live CloudFormation replacement protection has changed.");
  }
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
  const [template] = await Promise.all([
    withAwsEvidence(readAwsTemplate(read, stack.id, digest), checking, "GetTemplate", stack.id, digest),
    withAwsEvidence(verifyAwsStackPolicy(input, read, stack), checking, "GetStackPolicy", stack.id),
  ]);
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
  const serviceEmpty = service === undefined || (service.stable === true && service.desiredCount === 0 && service.pendingCount === 0 &&
    service.runningCount === 0 && Array.isArray(service.deployments) && service.deployments.length === 1 &&
    service.deployments[0]?.rolloutState === "COMPLETED" && service.deployments[0]?.pendingCount === 0 &&
    service.deployments[0]?.runningCount === 0);
  return native.stack.desired === 0 && serviceEmpty && native.tasks.every((task) => task.status === "STOPPED") &&
    native.attachedTaskEnis.length === 0 && native.targets.length === 0;
}

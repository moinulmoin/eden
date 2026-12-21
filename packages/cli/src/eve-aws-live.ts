import { AwsRequestFailure, ownership, pages, rows, stringPages, type AwsData, type AwsRead } from "./eve-aws-api.js";
import { awsResourceNames, type AwsNativeIdentity } from "./eve-aws-contract.js";
import { awsArn, type AwsStack, proveStackOwner } from "./eve-aws-stack.js";
import type { AwsStackInput } from "./eve-aws-template.js";

// What a deploy or destroy needs to know about the live AWS state, read directly: the CloudFormation stack's own
// inventory of its members (logical id, type, physical id), the ECS service and task posture, the target group's
// registered endpoints and the runtime secret's version labels. CloudFormation owns every member's configuration;
// these reads observe outcomes, they do not verify one. Nothing here is corroborated against local records: the
// live read is the state, and each command step recomputes its preconditions from it.

export interface AwsLiveService {
  readonly serviceArn: string;
  readonly status: string;
  readonly desiredCount: number;
  readonly runningCount: number;
  readonly pendingCount: number;
  readonly deployments: readonly AwsData[];
  readonly stable: boolean;
  readonly drained: boolean;
}

export interface AwsLiveSecret {
  readonly resource: AwsNativeIdentity;
  readonly versions: ReadonlyMap<string, readonly string[]>;
  readonly current?: string;
}

export interface AwsClusterTask {
  readonly arn: string;
  readonly status: string;
  readonly desired: string;
  readonly raw: AwsData;
}

function count(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    ownership("AWS returned an invalid ECS task or service count.", { name: field, value });
  }
  return value;
}

async function readAwsMembers(read: AwsRead, stackId: string): Promise<Readonly<Record<string, AwsNativeIdentity>>> {
  const members = await pages(read, "ListStackResources", { StackName: stackId }, "StackResourceSummaries");
  const result: Record<string, AwsNativeIdentity> = Object.create(null) as Record<string, AwsNativeIdentity>;
  for (const row of members) {
    const { LogicalResourceId: logicalId, ResourceType: kind, PhysicalResourceId: id, ResourceStatus: status } = row;
    if (typeof logicalId !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,254}$/u.test(logicalId) ||
        typeof kind !== "string" || !/^(?:AWS|Custom)::[A-Za-z0-9:]{1,128}$/u.test(kind) ||
        typeof id !== "string" || id.length === 0 || id.length > 1024 ||
        Object.hasOwn(result, logicalId) ||
        (status !== "CREATE_COMPLETE" && status !== "UPDATE_COMPLETE" && status !== "UPDATE_ROLLBACK_COMPLETE")) {
      ownership("The stack member inventory has an unknown, duplicate or uncommitted identity.");
    }
    result[logicalId] = { logicalId, kind: kind as AwsNativeIdentity["kind"], id };
  }
  return result;
}

async function listTaskArns(read: AwsRead, clusterArn: string, desiredStatus: "RUNNING" | "STOPPED"): Promise<readonly string[]> {
  const stem = `${clusterArn.replace(":cluster/", ":task/")}/`;
  const arns = await stringPages(read, "ListTasks", { cluster: clusterArn, desiredStatus }, "taskArns", "nextToken");
  for (const arn of arns) {
    if (!arn.startsWith(stem) || !/^[a-f0-9]{32}$/u.test(arn.slice(stem.length))) {
      ownership("ECS returned an out-of-cluster or malformed task ARN.");
    }
  }
  return arns;
}

// DescribeTasks for exact ARNs. ECS expires a stopped task from DescribeTasks with reason MISSING after about an hour,
// while its inventory entry stays listed; an arn in `tolerateMissing` may expire that way, any other miss is unexplainable.
export async function readAwsTasksExact(
  read: AwsRead, clusterArn: string, arns: readonly string[], tolerateMissing: ReadonlySet<string> = new Set(),
): Promise<{ readonly tasks: readonly AwsData[]; readonly expired: readonly string[] }> {
  const tasks: AwsData[] = [];
  const expired: string[] = [];
  for (let offset = 0; offset < arns.length; offset += 100) {
    const batch = arns.slice(offset, offset + 100);
    if (batch.length === 0) continue;
    const reply = await read("DescribeTasks", { cluster: clusterArn, tasks: batch, include: ["TAGS"] });
    const described = rows(reply.tasks);
    const found = new Map(described.map((task) => [task.taskArn, task]));
    const missing = rows(reply.failures, true);
    for (const arn of batch) {
      const task = found.get(arn);
      if (task !== undefined) { tasks.push(task); continue; }
      const failure = missing.find((entry) => entry.arn === arn);
      if (failure === undefined || failure.reason !== "MISSING" || !tolerateMissing.has(arn)) {
        ownership("ECS did not return an exact recorded task.");
      }
      expired.push(arn);
    }
  }
  return { tasks, expired };
}

async function readSecretVersions(read: AwsRead, arn: string): Promise<ReadonlyMap<string, readonly string[]>> {
  const versions = new Map<string, readonly string[]>();
  for (const entry of await pages(read, "ListSecretVersionIds", { SecretId: arn, IncludeDeprecated: true }, "Versions", "NextToken")) {
    if (typeof entry.VersionId !== "string" || versions.has(entry.VersionId)) {
      ownership("The runtime secret returned an unknown or duplicated version identity.", { name: "secret.versionId", value: entry.VersionId });
    }
    // AWS omits VersionStages entirely on a fully-deprecated version, and its label set is open. Only the shape is
    // validated — Eden's decisions read AWSCURRENT by string equality, so a label it does not know answers as
    // not-current, never as unowned. Missing and empty both read as no labels.
    if (entry.VersionStages !== undefined && (!Array.isArray(entry.VersionStages) || entry.VersionStages.some((stage) => typeof stage !== "string"))) {
      ownership("The runtime secret returned an invalid version stage.", { name: "secret.versionStages", value: entry.VersionStages });
    }
    versions.set(entry.VersionId, [...(entry.VersionStages as string[] | undefined) ?? []].sort());
  }
  return versions;
}

function exactTask(raw: AwsData, clusterArn: string): AwsClusterTask {
  const stem = `${clusterArn.replace(":cluster/", ":task/")}/`;
  const { taskArn: arn, lastStatus: status, desiredStatus: desired } = raw;
  if (typeof arn !== "string" || !arn.startsWith(stem) || !/^[a-f0-9]{32}$/u.test(arn.slice(stem.length))) {
    ownership("ECS returned a task outside the exact cluster.", { name: "task.taskArn", value: arn });
  }
  // The lifecycle is a string, never an enum membership: a state AWS adds later reads as not-RUNNING and not-STOPPED
  // to every decision here, which fails safe — rejecting it would brick the inspect the way the deployment enum did.
  if (typeof status !== "string" || status.length === 0) {
    ownership("ECS returned a task without a lifecycle state.", { name: "task.lastStatus", value: status });
  }
  if ((desired !== "RUNNING" && desired !== "STOPPED") || (status === "STOPPED" && desired !== "STOPPED") || raw.clusterArn !== clusterArn) {
    ownership("ECS returned a task outside the exact lifecycle and desired state.", { name: "task.desiredStatus", value: desired });
  }
  return { arn, status, desired, raw };
}

export async function inspectAwsNative(input: AwsStackInput, stack: AwsStack, read: AwsRead) {
  proveStackOwner(stack, input);
  const members = await readAwsMembers(read, stack.id);
  const resources = Object.values(members).sort((a, b) => a.logicalId.localeCompare(b.logicalId));
  const { outputs } = stack;
  const repositoryMember = members.Repository;
  const secretMember = members.RuntimeSecret;
  if (repositoryMember === undefined || secretMember === undefined) ownership("The exact stack lacks its repository or secret member.");
  const names = awsResourceNames(input.identity);
  if (repositoryMember.id !== names.repository) ownership("The repository is not the exact stack member.");
  const repositoryArn = outputs.RepositoryArn;
  if (repositoryArn !== awsArn(input.config, "ecr", `repository/${names.repository}`)) {
    ownership("The exact stack does not output its exact repository ARN.");
  }
  const repositoryUri = outputs.RepositoryUri;
  if (typeof repositoryUri !== "string" || !repositoryUri.endsWith(`/${names.repository}`)) {
    ownership("The exact stack does not output its exact repository URI.");
  }
  const repository = { name: names.repository, arn: repositoryArn!, uri: repositoryUri, resource: repositoryMember };
  const secretArn = outputs.RuntimeSecretArn;
  if (secretArn !== secretMember.id || typeof secretArn !== "string" ||
      !secretArn.startsWith(awsArn(input.config, "secretsmanager", `secret:${names.secret}-`))) {
    ownership("The exact stack does not output its exact runtime secret ARN.");
  }
  const versions = await readSecretVersions(read, secretArn);
  let current: string | undefined;
  for (const [id, labels] of versions) {
    if (!labels.includes("AWSCURRENT")) continue;
    if (current !== undefined || labels.length !== 1) ownership("The runtime secret has ambiguous current versions.");
    current = id;
  }
  const secret: AwsLiveSecret = { resource: secretMember, versions, ...(current === undefined ? {} : { current }) };
  const clusterArn = outputs.ClusterArn;
  if (typeof clusterArn !== "string" || clusterArn !== awsArn(input.config, "ecs", `cluster/${names.cluster}`)) {
    ownership("The exact stack does not output its exact ECS cluster ARN.");
  }
  const definitions: Record<string, string> = {};
  for (const logicalId of ["ServiceDefinition", "MigrationDefinition"] as const) {
    const member = members[logicalId];
    if (member !== undefined) definitions[logicalId] = member.id;
  }
  const serviceArn = outputs.ServiceArn;
  let service: AwsLiveService | undefined;
  if (serviceArn !== undefined) {
    if (typeof serviceArn !== "string" || serviceArn !== awsArn(input.config, "ecs", `service/${names.cluster}/${names.service}`)) {
      ownership("The exact stack does not output its exact ECS service ARN.");
    }
    const reply = await read("DescribeServices", { cluster: clusterArn, services: [serviceArn] });
    const services = rows(reply.services);
    const observed = services[0];
    if (services.length !== 1 || observed === undefined || rows(reply.failures, true).length !== 0 ||
        observed.serviceArn !== serviceArn || observed.clusterArn !== clusterArn || observed.status !== "ACTIVE") {
      ownership("ECS did not return the exact active service.");
    }
    // The service reads validate shape, never enum membership: AWS extends its deployment states over time (the
    // service-deployments era added rollback states the legacy array answers as strings), and a state Eden does not
    // know is a state its decisions fail to match — the service reads as not stable, not drained, never serving —
    // which is the safe answer. Rejecting the unknown as unowned is how an AWS addition bricks every update.
    const desiredCount = count(observed.desiredCount, "service.desiredCount");
    const runningCount = count(observed.runningCount, "service.runningCount");
    const pendingCount = count(observed.pendingCount, "service.pendingCount");
    const deployments = rows(observed.deployments);
    for (const deployment of deployments) {
      if (deployment.status !== undefined && typeof deployment.status !== "string") {
        ownership("AWS returned an invalid ECS service deployment status.", { name: "deployment.status", value: deployment.status });
      }
      if (deployment.rolloutState !== undefined && typeof deployment.rolloutState !== "string") {
        ownership("AWS returned an invalid ECS service deployment rollout state.", { name: "deployment.rolloutState", value: deployment.rolloutState });
      }
      count(deployment.desiredCount, "deployment.desiredCount");
      count(deployment.runningCount, "deployment.runningCount");
      count(deployment.pendingCount, "deployment.pendingCount");
    }
    const primaries = deployments.filter((deployment) => deployment.status === "PRIMARY");
    const [primary] = primaries;
    const definition = definitions.ServiceDefinition;
    const stable = deployments.length === 1 && primary !== undefined && primary.rolloutState === "COMPLETED" &&
      primary.taskDefinition === definition && count(primary.runningCount, "deployment.runningCount") === desiredCount && count(primary.pendingCount, "deployment.pendingCount") === 0 &&
      desiredCount === stack.desired && runningCount === desiredCount && pendingCount === 0;
    // Drained is what ECS reports, not what the parameter asked for: a deployment that still wants a task is not
    // drained even when nothing runs or pends right now, since ECS can start one at any moment.
    const drained = stack.desired === 0 && desiredCount === 0 && runningCount === 0 && pendingCount === 0 &&
      deployments.every((deployment) => deployment.rolloutState !== "IN_PROGRESS" && count(deployment.desiredCount, "deployment.desiredCount") === 0 &&
        (deployment.runningCount as number ?? 0) === 0 && (deployment.pendingCount as number ?? 0) === 0);
    service = { serviceArn, status: "ACTIVE", desiredCount, runningCount, pendingCount, deployments, stable, drained };
  }
  const [runningArns, stoppedArns] = await Promise.all([
    listTaskArns(read, clusterArn, "RUNNING"),
    listTaskArns(read, clusterArn, "STOPPED"),
  ]);
  const arns = [...new Set([...runningArns, ...stoppedArns])].sort();
  // Only tasks the stopped inventory listed may expire from DescribeTasks; a running-listing miss is unexplainable.
  const described = arns.length === 0 ? [] : (await readAwsTasksExact(read, clusterArn, arns, new Set(stoppedArns))).tasks;
  const tasks = described.map((task) => exactTask(task, clusterArn));
  const albDnsName = outputs.AlbDnsName;
  if (typeof albDnsName !== "string" || albDnsName.length === 0) ownership("The exact stack does not output its load balancer's DNS name.");
  const targetGroupArn = outputs.TargetGroupArn;
  const targets: AwsData[] = [];
  if (typeof targetGroupArn === "string") {
    const reply = await read("DescribeTargetHealth", { TargetGroupArn: targetGroupArn });
    targets.push(...rows(reply.TargetHealthDescriptions, true));
  }
  return {
    stack, resources, members, repository, secret, targets,
    ecs: { clusterArn, serviceArn, definitions, service },
    tasks,
    albDnsName,
  };
}

export type AwsNative = Awaited<ReturnType<typeof inspectAwsNative>>;

// Whether a recorded retained storage member is still there billing, by one exact read: the target state says what to
// look for and the read says whether it is still there, so an operator-removed member is no longer listed. A log group
// is a name: a group the name now resolves to is Eden's own only when its creation time matches the time the inventory
// recorded before the stack deleted, and a group whose creation time the inventory never recorded cannot be told from
// a same-name replacement at all — both are still listed, marked unverified, since something with the exact name is
// there either way. The file system is read by its physical id, which a replacement never repeats, so it needs no
// such comparison. A read failure stands as the command's error rather than claiming absence.
export async function verifyAwsRetained(read: AwsRead, retained: readonly AwsNativeIdentity[]): Promise<readonly AwsNativeIdentity[]> {
  const present: AwsNativeIdentity[] = [];
  for (const item of retained) {
    const birth = item.birth !== undefined && "createdAt" in item.birth ? item.birth.createdAt : undefined;
    if (item.kind === "AWS::EFS::FileSystem") {
      const reply = await read("DescribeFileSystems", { FileSystemId: item.id }).catch((error: unknown) => {
        if (error instanceof AwsRequestFailure && error.identifies("FileSystemNotFound", item.id)) return undefined;
        throw error;
      });
      if (reply === undefined) continue;
      const systems = rows(reply.FileSystems);
      if (systems.length === 0) continue;
      const creationTime = systems.length === 1 && systems[0]?.FileSystemId === item.id ? systems[0].CreationTime : undefined;
      if (!(creationTime instanceof Date)) ownership("EFS did not return the exact retained file system.");
      // The read is by the physical id a replacement never repeats: what it returns is the member, listed with the
      // creation time AWS reports for it.
      present.push({ ...item, birth: { createdAt: creationTime.toISOString() } });
    } else if (item.kind === "AWS::Logs::LogGroup") {
      const reply = await read("DescribeLogGroups", { logGroupNamePrefix: item.id });
      const groups = rows(reply.logGroups);
      const matches = groups.filter((group) => group.logGroupName === item.id);
      if (matches.length === 0) continue;
      if (matches.length !== 1 || typeof matches[0]?.creationTime !== "number") {
        ownership("CloudWatch Logs did not return the exact retained log group.");
      }
      const createdAt = new Date(matches[0].creationTime as number).toISOString();
      if (birth !== undefined && createdAt === birth) { present.push(item); continue; }
      // The name resolves to a group whose creation time is not the one the inventory recorded — a same-name
      // replacement, or one the inventory never stamped. It is listed as unverified, never with the foreign
      // creation time adopted as its own.
      present.push({ ...item, unverifiedName: true });
    } else {
      present.push(item);
    }
  }
  return present;
}

// The retained-list entries stopped tasks leave behind: ECS task metadata is not purged when the stack deletes.
export function awsTaskReceipt(native: AwsNative): readonly AwsNativeIdentity[] {
  return native.tasks.map((task) => ({
    logicalId: `Task${task.arn.split("/").at(-1)!}`, kind: "AWS::ECS::Task" as const,
    id: task.arn, parentId: native.ecs.clusterArn,
  }));
}

// The network is safe to write secrets over or delete when the service is quiesced, every deployment wants no task,
// every task in the cluster is stopped, and the target group is empty.
export function isAwsDrained(native: AwsNative): boolean {
  const service = native.ecs.service;
  return native.stack.desired === 0 && (service === undefined || service.drained) &&
    native.tasks.every((task) => task.status === "STOPPED") &&
    native.targets.length === 0;
}

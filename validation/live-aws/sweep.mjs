import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import {
  arnSuffix, AwsPageError, AwsScopeError, createAws, entrypoint, EvidenceTimeout, expiryKey, isAwsError, managerKey, managerValue,
  pages, pinScope, readConfig, refersTo, runKey, sameTags, tagObject, tagsOf, until, uuid,
} from "./aws.mjs";

const stackArn = /^stack\/([a-zA-Z][a-zA-Z0-9-]{0,127})\/[0-9a-f-]{36}$/u;
const fsId = /^fs-(?:[0-9a-f]{8}|[0-9a-f]{17})$/u;
const logName = /^[.\-/_#a-zA-Z0-9]{1,512}$/u;
const deletableStacks = new Set([
  "CREATE_COMPLETE", "CREATE_FAILED", "ROLLBACK_COMPLETE", "ROLLBACK_FAILED", "UPDATE_COMPLETE", "UPDATE_FAILED",
  "UPDATE_ROLLBACK_COMPLETE", "UPDATE_ROLLBACK_FAILED", "DELETE_FAILED",
]);
const stackKinds = new Set([
  "AWS::EC2::SecurityGroup", "AWS::EC2::SecurityGroupEgress", "AWS::EC2::SecurityGroupIngress",
  "AWS::ECR::Repository", "AWS::ECS::Cluster", "AWS::ECS::Service", "AWS::ECS::TaskDefinition",
  "AWS::EFS::FileSystem", "AWS::EFS::AccessPoint", "AWS::EFS::MountTarget",
  "AWS::ElasticLoadBalancingV2::LoadBalancer", "AWS::ElasticLoadBalancingV2::Listener",
  "AWS::ElasticLoadBalancingV2::ListenerRule", "AWS::ElasticLoadBalancingV2::TargetGroup",
  "AWS::IAM::Role", "AWS::Logs::LogGroup", "AWS::SecretsManager::Secret",
  "AWS::RDS::DBInstance", "AWS::RDS::DBParameterGroup", "AWS::RDS::DBSubnetGroup",
]);
const billableKinds = new Set([
  "AWS::ECR::Repository", "AWS::ECS::Service", "AWS::EFS::FileSystem",
  "AWS::ElasticLoadBalancingV2::LoadBalancer", "AWS::Logs::LogGroup",
  "AWS::RDS::DBInstance", "AWS::SecretsManager::Secret",
]);

const dryRun = "Rerun sweep.mjs with --config and no --apply.";
const inspectStack = "Reconcile the exact CloudFormation stack and its events before another dry run.";
const inspectNative = "Inspect the exact EFS or log-group identity and tags before another dry run.";
const drain = "Reconcile and drain the exact stack with Eden destroy before another dry run.";
const checkInventory = "Check the named AWS inventory operation and restore complete responses before another dry run.";
const faults = {
  ARGS: ["Invalid sweep arguments.", "Pass --config <path>; add --apply only to delete."],
  CONFIG: ["The sweep config is unreadable or invalid.", "Supply nonsecret JSON with the approved account, region and profile."],
  CREDENTIALS: ["The selected AWS profile could not be loaded.", "Restore the named sandbox profile, then run a dry sweep."],
  CLIENT_OVERRIDE: ["The environment overrides SDK endpoints, credentials files or certificate trust.", "Remove the overrides and rerun a dry sweep with the standard sandbox profile."],
  REGION_OVERRIDE: ["The environment selects a region outside the sweep config.", "Remove the region override or set it to the approved region."],
  REGION_MISMATCH: ["The AWS client region does not match the sweep config.", "Select the approved sandbox region and rerun dry-run."],
  ACCOUNT_MISMATCH: ["STS did not prove the configured sandbox account.", "Select the approved sandbox profile and rerun dry-run."],
  PRINCIPAL_UNSUPPORTED: ["STS did not return a supported non-root sandbox principal.", "Select the approved sandbox IAM user or assumed role."],
  PAGE_ITEMS_MISSING: ["An AWS inventory page omitted its item list.", checkInventory],
  PAGE_CURSOR_INVALID: ["An AWS inventory cursor was invalid, contradictory, repeated or over the page limit.", checkInventory],
  ACCESS_DENIED: ["AWS denied the named operation.", "Restore sandbox permission for that operation and run a dry sweep; verify any unproved delete first."],
  THROTTLED: ["AWS throttled the named operation.", "Wait for the sandbox request limit to recover, verify any unproved delete, then run a dry sweep."],
  NOT_FOUND_UNPROVEN: ["AWS returned a not-found response that does not prove absence of the requested identity.", "Read the exact identity and verify its AWS response before retrying."],
  REQUEST_FAILED: ["The named AWS read failed without usable evidence.", checkInventory],
  DELETE_REQUEST_UNVERIFIED: ["The delete request returned no usable proof of its outcome.", "Inspect the exact surviving identity or deletion event before retrying any write."],
  UNEXPECTED: ["Sweep stopped without usable evidence.", dryRun],
  STACK_ID_INVALID: ["A stack ID is not a CloudFormation ARN in the approved account and region.", checkInventory],
  STACK_INDEX_INVALID: ["The CloudFormation stack list has a mismatched name, missing state, or duplicate ID.", checkInventory],
  STACK_LOOKUP_INVALID: ["The exact stack lookup did not return one matching stack and birth time.", inspectStack],
  STACK_INVENTORY_CHANGED: ["A stack disappeared or changed state during inventory.", inspectStack],
  STACK_MEMBERS_INVALID: ["A stack member has missing identity or state, or a duplicate logical ID.", inspectStack],
  EFS_ID_INVALID: ["The EFS file system ID is missing or invalid.", inspectNative],
  EFS_LOOKUP_INVALID: ["The EFS response did not prove the expected account, file system and creation identity.", inspectNative],
  LOG_NAME_INVALID: ["The CloudWatch log group name is invalid.", inspectNative],
  LOG_LOOKUP_INVALID: ["The CloudWatch response did not prove the expected group name, ARN and birth.", inspectNative],
  TAGS_INVALID: ["AWS returned no usable set of resource tags.", "Read the exact resource tags, then run a dry sweep."],
  INVENTORY_DUPLICATE: ["AWS returned the same exact identity more than once during inventory.", checkInventory],
  STACK_NOT_SETTLED: ["The stack is still changing or its state does not permit sweep deletion.", "Wait for CloudFormation to settle or reconcile the exact failed stack before running a dry sweep."],
  STACK_KIND_UNKNOWN: ["The stack contains a resource kind that sweep does not manage.", "Review that stack's members manually; do not use sweep to delete it."],
  STACK_CHANGED: ["The stack state, role, birth or tags changed before deletion.", inspectStack],
  STACK_NESTED: ["Sweep cannot delete a nested stack or a stack owned by another stack.", "Reconcile the enclosing stack through its owner."],
  STACK_TERMINATION_PROTECTED: ["CloudFormation termination protection is enabled.", "Leave the stack in place until its owner resolves termination protection."],
  ECS_SERVICE_ID_INVALID: ["The stack's ECS service ARN is not in the approved scope.", inspectStack],
  ECS_CLUSTER_NOT_MEMBER: ["The ECS service's cluster is not a member of this stack.", inspectStack],
  ECS_SERVICE_UNPROVEN: ["ECS did not return the exact stack-member service and cluster.", inspectStack],
  ECS_SERVICE_NOT_DRAINED: ["The exact ECS service and its deployments are not proved to be at zero desired, running and pending tasks.", drain],
  ALB_ID_INVALID: ["A load balancer or target group ARN is outside the approved scope.", inspectStack],
  ALB_FOREIGN_TARGET_GROUP: ["A load balancer has a target group outside the exact stack membership.", inspectStack],
  ALB_FOREIGN_LISTENER: ["A load balancer has a listener outside the exact stack membership.", inspectStack],
  ALB_RULE_UNPROVEN: ["A listener has foreign rules or its default rule could not be proved.", inspectStack],
  ALB_HEALTH_UNPROVEN: ["ELB did not return a complete target health inventory.", checkInventory],
  ALB_TARGET_REGISTERED: ["A stack target group still has registered targets.", drain],
  ALB_TARGET_FOREIGN: ["A running stack's target group has a registration that is not one of its own service's tasks.", inspectStack],
  EFS_MOUNT_UNPROVEN: ["EFS has a mount target outside the proved stack membership.", inspectNative],
  EFS_ACCESS_POINT_UNPROVEN: ["EFS has an access point outside the proved stack membership.", inspectNative],
  EFS_REPLICATION_PRESENT: ["The EFS file system has a replication configuration.", "Leave the replicated file system intact and reconcile it with its owner."],
  LOG_SUBSCRIPTION_PRESENT: ["The log group has a subscription filter.", "Leave the log group intact and reconcile the filter with its owner."],
  LOG_METRIC_FILTER_PRESENT: ["The log group has a metric filter.", "Leave the log group intact and reconcile the filter with its owner."],
  STACK_DELETE_FAILED: ["CloudFormation reported DELETE_FAILED for the exact stack.", inspectStack],
  RUN_STACK_AMBIGUOUS: ["More than one stack other than the fixture carries this run's tags.", inspectStack],
  REPOSITORY_UNPROVEN: ["The run stack's ECR repository does not carry this run's tags or its images could not be listed.", inspectStack],
  IMAGE_DELETE_UNVERIFIED: ["ECR did not confirm the deletion of every image by digest.", inspectStack],
  STACK_DELETE_UNVERIFIED: ["The deadline expired without a matching CloudFormation deletion event.", inspectStack],
  STACK_MEMBER_DELETE_UNVERIFIED: ["A stack member has no exact deletion or allowed retention receipt.", inspectStack],
  NATIVE_STACK_MEMBER: ["A live stack still lists the exact native resource.", "Reconcile the live stack through its owner; do not delete the native resource directly."],
  NATIVE_PARENT_PRESENT: ["The native resource's tagged parent stack is still present.", "Reconcile the tagged stack through its owner; do not delete the native resource directly."],
  NATIVE_KIND_UNKNOWN: ["Sweep does not support deleting this native resource kind.", "Leave the resource intact and verify its owner."],
  NATIVE_CHANGED: ["The native resource disappeared or changed birth or tags before deletion.", inspectNative],
  EFS_NOT_READY: ["The EFS file system is not available with zero mount targets.", inspectNative],
  NATIVE_REPLACED: ["A different creation identity appeared after the native delete request.", "Keep the replacement intact and inspect both creation identities."],
  NATIVE_DELETE_UNVERIFIED: ["The deadline expired without exact native absence.", inspectNative],
};

class SweepRefusal extends Error {}

function requireProof(condition, reason) {
  if (!condition) throw new SweepRefusal(reason);
}

function readTags(parse, source) {
  try { return parse(source); } catch { throw new SweepRefusal("TAGS_INVALID"); }
}

async function confirmDeletion(reason, read, options) {
  try { await until(read, options); } catch (error) {
    if (error instanceof EvidenceTimeout) throw new SweepRefusal(reason);
    throw error;
  }
}

export function stackName(scope, id) {
  const match = stackArn.exec(arnSuffix(scope, "cloudformation", id, stackArn) ?? "");
  requireProof(match, "STACK_ID_INVALID");
  return match[1];
}

async function stackIndex(aws, scope) {
  const rows = await pages(aws, "cfn", "listStacks", {}, "StackSummaries");
  const ids = new Set();
  for (const row of rows) {
    requireProof(stackName(scope, row?.StackId) === row.StackName && typeof row.StackStatus === "string" && row.StackStatus &&
      !ids.has(row.StackId), "STACK_INDEX_INVALID");
    ids.add(row.StackId);
  }
  return rows.filter((row) => row.StackStatus !== "DELETE_COMPLETE");
}

export async function readStack(aws, scope, id) {
  const name = stackName(scope, id);
  let page;
  try {
    page = await aws.call("cfn", "describeStacks", { StackName: id });
  } catch (error) {
    if (isAwsError(error, "ValidationError", 400) && error.message === `Stack with id ${id} does not exist`) return null;
    throw error;
  }
  requireProof(page?.NextToken === undefined && Array.isArray(page?.Stacks) && page.Stacks.length === 1, "STACK_LOOKUP_INVALID");
  const row = page.Stacks[0];
  requireProof(row?.StackId === id && row.StackName === name && typeof row.StackStatus === "string" &&
    row.CreationTime instanceof Date && Number.isFinite(row.CreationTime.getTime()) &&
    (row.LastUpdatedTime === undefined || row.LastUpdatedTime instanceof Date && Number.isFinite(row.LastUpdatedTime.getTime())),
  "STACK_LOOKUP_INVALID");
  return {
    kind: "stack", id, name, birth: row.CreationTime.getTime(), tags: readTags(tagsOf, row.Tags ?? []),
    changed: row.LastUpdatedTime?.getTime(), state: row.StackStatus, row,
  };
}

export async function stackMembers(aws, id) {
  const members = await pages(aws, "cfn", "listStackResources", { StackName: id }, "StackResourceSummaries");
  const seen = new Set();
  return members.map((member) => {
    const { LogicalResourceId: logical, PhysicalResourceId: physical, ResourceType: type, ResourceStatus: status } = member ?? {};
    requireProof(typeof logical === "string" && logical && !seen.has(logical) && typeof type === "string" && type &&
      typeof status === "string" && status, "STACK_MEMBERS_INVALID");
    seen.add(logical);
    return { logical, type, id: physical, status };
  });
}

function fileSystem(scope, row) {
  requireProof(row && fsId.test(row.FileSystemId ?? "") && row.OwnerId === scope.account &&
    row.FileSystemArn === `arn:aws:elasticfilesystem:${scope.region}:${scope.account}:file-system/${row.FileSystemId}` &&
    row.CreationTime instanceof Date && Number.isFinite(row.CreationTime.getTime()) && Number.isInteger(row.NumberOfMountTargets), "EFS_LOOKUP_INVALID");
  return { kind: "efs", id: row.FileSystemId, birth: row.CreationTime.getTime(), tags: readTags(tagsOf, row.Tags), row };
}

export async function readFileSystem(aws, scope, id) {
  requireProof(typeof id === "string" && fsId.test(id), "EFS_ID_INVALID");
  let page;
  try {
    page = await aws.call("efs", "describeFileSystems", { FileSystemId: id });
  } catch (error) {
    if (isAwsError(error, "FileSystemNotFound", 404) && refersTo(error, /\bfs-[0-9a-f]+\b/gu, id)) return null;
    throw error;
  }
  requireProof(page?.NextMarker === undefined && Array.isArray(page?.FileSystems) && page.FileSystems.length === 1, "EFS_LOOKUP_INVALID");
  const item = fileSystem(scope, page.FileSystems[0]);
  requireProof(item.id === id, "EFS_LOOKUP_INVALID");
  return item;
}

export function logArn(scope, name) {
  requireProof(typeof name === "string" && logName.test(name), "LOG_NAME_INVALID");
  return `arn:aws:logs:${scope.region}:${scope.account}:log-group:${name}`;
}

async function logGroup(aws, scope, row) {
  const id = logArn(scope, row?.logGroupName);
  requireProof((row.logGroupArn ?? row.arn) === (row.logGroupArn === undefined ? id + ":*" : id) &&
    Number.isSafeInteger(row.creationTime) && row.creationTime > 0, "LOG_LOOKUP_INVALID");
  const tags = readTags(tagObject, (await aws.call("logs", "listTagsForResource", { resourceArn: id }))?.tags);
  return { kind: "logs", id, name: row.logGroupName, birth: row.creationTime, tags };
}

export async function readLogGroup(aws, scope, id) {
  const name = arnSuffix(scope, "logs", id, /^log-group:[.\-/_#a-zA-Z0-9]{1,512}$/u)?.slice("log-group:".length);
  requireProof(name, "LOG_LOOKUP_INVALID");
  const rows = await pages(aws, "logs", "describeLogGroups", { logGroupIdentifiers: [name] }, "logGroups", "nextToken");
  if (!rows.length) return null;
  requireProof(rows.length === 1 && rows[0]?.logGroupName === name, "LOG_LOOKUP_INVALID");
  return logGroup(aws, scope, rows[0]);
}

function owned(item) {
  const tags = item.tags;
  const expiry = tags[expiryKey];
  const date = Date.parse(expiry);
  return tags[managerKey] === managerValue && uuid.test(tags[runKey] ?? "") &&
    Number.isFinite(date) && new Date(date).toISOString() === expiry;
}

function unchanged(before, after) {
  return after && before.id === after.id && before.birth === after.birth && before.changed === after.changed &&
    sameTags(before.tags, after.tags);
}

// The IP and port each target group of a running stack may hold: the private address of every task of the stack's own
// service that names that target group, at the container port the service registers.
async function serviceTargets(aws, scope, members) {
  const allowed = new Map();
  for (const { id } of members.filter(({ type }) => type === "AWS::ECS::Service")) {
    const suffix = arnSuffix(scope, "ecs", id, /^service\/[\w-]+\/[\w-]+$/u);
    requireProof(suffix, "ECS_SERVICE_ID_INVALID");
    const [, name] = suffix.split("/");
    const cluster = `arn:aws:ecs:${scope.region}:${scope.account}:cluster/${name}`;
    requireProof(members.some((member) => member.type === "AWS::ECS::Cluster" && (member.id === name || member.id === cluster)),
      "ECS_CLUSTER_NOT_MEMBER");
    const { services, failures } = await aws.call("ecs", "describeServices", { cluster, services: [id] }) ?? {};
    requireProof(Array.isArray(failures) && failures.length === 0 && Array.isArray(services) && services.length === 1 &&
      services[0]?.serviceArn === id && services[0].clusterArn === cluster && Array.isArray(services[0].loadBalancers), "ECS_SERVICE_UNPROVEN");
    const arns = await pages(aws, "ecs", "listTasks", { cluster, serviceName: id }, "taskArns", "nextToken");
    const tasks = arns.length === 0 ? [] : (await aws.call("ecs", "describeTasks", { cluster, tasks: arns }))?.tasks;
    requireProof(Array.isArray(tasks) && tasks.length === arns.length, "ECS_SERVICE_UNPROVEN");
    const addresses = tasks.map((task) => {
      requireProof(arns.includes(task?.taskArn) && task.clusterArn === cluster && task.group === `service:${name}`, "ECS_SERVICE_UNPROVEN");
      const details = (task.attachments ?? []).filter((item) => item?.type === "ElasticNetworkInterface").flatMap((item) => item.details ?? []);
      return details.find((detail) => detail?.name === "privateIPv4Address")?.value;
    }).filter((address) => typeof address === "string");
    for (const { targetGroupArn, containerPort } of services[0].loadBalancers) {
      requireProof(typeof targetGroupArn === "string" && Number.isInteger(containerPort), "ECS_SERVICE_UNPROVEN");
      const set = allowed.get(targetGroupArn) ?? new Set();
      for (const address of addresses) set.add(`${address}:${containerPort}`);
      allowed.set(targetGroupArn, set);
    }
  }
  return allowed;
}

async function assertDrainedServices(aws, scope, members) {
  for (const { id } of members.filter(({ type }) => type === "AWS::ECS::Service")) {
    const suffix = arnSuffix(scope, "ecs", id, /^service\/[\w-]+\/[\w-]+$/u);
    requireProof(suffix, "ECS_SERVICE_ID_INVALID");
    const [, name] = suffix.split("/");
    const cluster = `arn:aws:ecs:${scope.region}:${scope.account}:cluster/${name}`;
    requireProof(members.some((member) => member.type === "AWS::ECS::Cluster" && (member.id === name || member.id === cluster)),
      "ECS_CLUSTER_NOT_MEMBER");
    const { services, failures } = await aws.call("ecs", "describeServices", { cluster, services: [id] }) ?? {};
    requireProof(Array.isArray(failures) && failures.length === 0 && Array.isArray(services) && services.length === 1 &&
      services[0]?.serviceArn === id && services[0].clusterArn === cluster, "ECS_SERVICE_UNPROVEN");
    const { desiredCount, runningCount, pendingCount, deployments } = services[0];
    requireProof(desiredCount === 0 && runningCount === 0 && pendingCount === 0 && Array.isArray(deployments) &&
      deployments.every((item) => item?.desiredCount === 0 && item.runningCount === 0 && item.pendingCount === 0), "ECS_SERVICE_NOT_DRAINED");
  }
}

async function assertAlbAttachments(aws, scope, members, { running = false } = {}) {
  const own = running ? await serviceTargets(aws, scope, members) : new Map();
  const contains = (type, id) => members.some((member) => member.type === "AWS::ElasticLoadBalancingV2::" + type && member.id === id);
  for (const { id } of members.filter(({ type }) => type === "AWS::ElasticLoadBalancingV2::LoadBalancer")) {
    requireProof(arnSuffix(scope, "elasticloadbalancing", id, /^loadbalancer\/app\/[\w-]+\/[0-9a-f]+$/u), "ALB_ID_INVALID");
    const listeners = await pages(aws, "elb", "describeListeners", { LoadBalancerArn: id }, "Listeners", "Marker", "NextMarker");
    const groups = await pages(aws, "elb", "describeTargetGroups", { LoadBalancerArn: id }, "TargetGroups", "Marker", "NextMarker");
    requireProof(groups.every((group) => typeof group?.TargetGroupArn === "string" && contains("TargetGroup", group.TargetGroupArn)),
      "ALB_FOREIGN_TARGET_GROUP");
    for (const listener of listeners) {
      requireProof(listener?.LoadBalancerArn === id && typeof listener.ListenerArn === "string" && contains("Listener", listener.ListenerArn),
        "ALB_FOREIGN_LISTENER");
      const { ListenerArn } = listener;
      const rules = await pages(aws, "elb", "describeRules", { ListenerArn }, "Rules", "Marker", "NextMarker");
      requireProof(rules.filter((rule) => rule?.IsDefault === true).length === 1 &&
        rules.every((rule) => typeof rule?.RuleArn === "string" && (contains("ListenerRule", rule.RuleArn) ||
          rule.IsDefault === true && rule.RuleArn.startsWith(ListenerArn.replace(":listener/", ":listener-rule/") + "/"))), "ALB_RULE_UNPROVEN");
    }
  }
  for (const { id } of members.filter(({ type }) => type === "AWS::ElasticLoadBalancingV2::TargetGroup")) {
    requireProof(arnSuffix(scope, "elasticloadbalancing", id, /^targetgroup\/[\w-]+\/[0-9a-f]+$/u), "ALB_ID_INVALID");
    const health = await aws.call("elb", "describeTargetHealth", { TargetGroupArn: id });
    requireProof(Array.isArray(health?.TargetHealthDescriptions), "ALB_HEALTH_UNPROVEN");
    // A service still running keeps its own tasks registered, and CloudFormation deregisters them while it deletes the stack;
    // any other registration refuses.
    if (!running) requireProof(health.TargetHealthDescriptions.length === 0, "ALB_TARGET_REGISTERED");
    else {
      requireProof(health.TargetHealthDescriptions.every(({ Target } = {}) =>
        own.get(id)?.has(`${Target?.Id}:${Target?.Port}`) === true), "ALB_TARGET_FOREIGN");
    }
  }
}

async function assertNativeAttachments(aws, scope, kind, id, members = []) {
  if (kind === "efs") {
    requireProof(typeof id === "string" && fsId.test(id), "EFS_ID_INVALID");
    const contains = (type, physical) => typeof physical === "string" && members.some((member) =>
      member.type === type && member.id === physical && !["DELETE_COMPLETE", "DELETE_SKIPPED"].includes(member.status));
    const mounts = await pages(aws, "efs", "describeMountTargets", { FileSystemId: id }, "MountTargets", "Marker", "NextMarker");
    requireProof(mounts.every((mount) => mount?.FileSystemId === id && contains("AWS::EFS::MountTarget", mount.MountTargetId)),
      "EFS_MOUNT_UNPROVEN");
    const points = await pages(aws, "efs", "describeAccessPoints", { FileSystemId: id }, "AccessPoints");
    requireProof(points.every((point) => point?.FileSystemId === id && contains("AWS::EFS::AccessPoint", point.AccessPointId)),
      "EFS_ACCESS_POINT_UNPROVEN");
    let replication;
    try {
      replication = await pages(aws, "efs", "describeReplicationConfigurations", { FileSystemId: id }, "Replications");
    } catch (error) {
      if (!isAwsError(error, "ReplicationNotFound", 404) || !refersTo(error, /\bfs-[0-9a-f]+\b/gu, id)) throw error;
      replication = [];
    }
    requireProof(!replication.length, "EFS_REPLICATION_PRESENT");
  } else {
    logArn(scope, id);
    const subscriptions = await pages(aws, "logs", "describeSubscriptionFilters", { logGroupName: id }, "subscriptionFilters", "nextToken");
    requireProof(!subscriptions.length, "LOG_SUBSCRIPTION_PRESENT");
    const metrics = await pages(aws, "logs", "describeMetricFilters", { logGroupName: id }, "metricFilters", "nextToken");
    requireProof(!metrics.length, "LOG_METRIC_FILTER_PRESENT");
  }
}

// With running, the service and its own registered tasks are expected and left for CloudFormation to stop. With
// repositoryBlocks, a DELETE_FAILED whose sole remaining member is the nonempty ECR repository, everything else deleted,
// answers "repository-blocked" for the caller to empty it and delete again. Reads use aws; the DeleteStack goes through
// writer, the identity that owns the stack.
export async function deleteStack(aws, scope, receipt, { running = false, repositoryBlocks = false, writer = aws } = {}) {
  requireProof(deletableStacks.has(receipt.state), "STACK_NOT_SETTLED");
  await pinScope(aws, scope);
  const members = await stackMembers(aws, receipt.id);
  requireProof(members.every((member) => stackKinds.has(member.type)), "STACK_KIND_UNKNOWN");
  const active = members.filter(({ status }) => !["DELETE_COMPLETE", "DELETE_SKIPPED"].includes(status));
  if (!running) await assertDrainedServices(aws, scope, active);
  await assertAlbAttachments(aws, scope, active, { running });
  for (const { type, id } of active) {
    if (!id) continue;
    if (type === "AWS::EFS::FileSystem") await assertNativeAttachments(aws, scope, "efs", id, members);
    if (type === "AWS::Logs::LogGroup") await assertNativeAttachments(aws, scope, "logs", id);
  }
  const token = randomUUID();
  await pinScope(aws, scope);
  const exact = await readStack(aws, scope, receipt.id);
  requireProof(unchanged(receipt, exact) && exact.state === receipt.state && exact.row.RoleARN === receipt.row.RoleARN, "STACK_CHANGED");
  requireProof(!exact.row.ParentId && !exact.row.RootId, "STACK_NESTED");
  requireProof(exact.row.EnableTerminationProtection !== true, "STACK_TERMINATION_PROTECTED");
  if (writer !== aws) await pinScope(writer, scope);
  await writer.call("cfn", "deleteStack", { StackName: exact.id, ClientRequestToken: token });
  let blocked = false;
  await confirmDeletion("STACK_DELETE_UNVERIFIED", async () => {
    const current = await readStack(aws, scope, exact.id);
    if (repositoryBlocks && current?.state === "DELETE_FAILED") {
      const left = (await stackMembers(aws, exact.id)).filter(({ type, status }) => status !== "DELETE_COMPLETE" &&
        !(status === "DELETE_SKIPPED" && (type === "AWS::EFS::FileSystem" || type === "AWS::Logs::LogGroup")));
      blocked = left.length === 1 && left[0].type === "AWS::ECR::Repository" && left[0].status === "DELETE_FAILED";
    }
    if (blocked) return true;
    requireProof(current?.state !== "DELETE_FAILED", "STACK_DELETE_FAILED");
    if (current && current.state !== "DELETE_COMPLETE") return false;
    const events = await pages(aws, "cfn", "describeStackEvents", { StackName: exact.id }, "StackEvents");
    return events.some((event) => event.StackId === exact.id && event.PhysicalResourceId === exact.id &&
      event.ResourceType === "AWS::CloudFormation::Stack" && event.LogicalResourceId === exact.name &&
      event.ClientRequestToken === token && event.ResourceStatus === "DELETE_COMPLETE");
  }, { timeout: 45 * 60_000, interval: 5_000 });
  if (blocked) return "repository-blocked";
  const deleted = await stackMembers(aws, exact.id);
  for (const { logical, type, id } of members) {
    if (!id) continue;
    const current = deleted.find((item) => item.logical === logical && item.type === type && item.id === id);
    requireProof(current?.status === "DELETE_COMPLETE" || current?.status === "DELETE_SKIPPED" &&
      (type === "AWS::EFS::FileSystem" || type === "AWS::Logs::LogGroup"), "STACK_MEMBER_DELETE_UNVERIFIED");
  }
}

// After an ambiguous deploy Eden's service can still run, and its task interfaces hold the fixture's client security group, so
// the fixture stack cannot be deleted first. This run's own Eden stack goes before it, by its exact id once its tags prove the
// run. Every check that the stack can be deleted (settled, known members, the load balancer holding only the service's own
// tasks, storage attachments, unchanged identity) passes, and the repository's own run tag is read, before anything is
// deleted. CloudFormation does not empty a repository, so the first delete ends DELETE_FAILED on it; only when the
// repository is the sole member left (the file system and log group alone may be skipped), the service and task definitions that pull its images already deleted, are the images
// deleted by digest and the stack deleted again. Any other DELETE_FAILED keeps the images and refuses. Then the file system
// and log group the delete retained go, the log group's events exported first. Reads use the fixture identity; the ECR and
// CloudFormation writes use the deploy identity, which owns them.
export async function deleteRunStack(aws, privileged, scope, { runId, except, exportTo, redact, exported }) {
  await pinScope(aws, scope);
  const stacks = [];
  for (const row of await stackIndex(aws, scope)) {
    if (row.StackId === except) continue;
    const exact = await readStack(aws, scope, row.StackId);
    if (exact && owned(exact) && exact.tags[runKey] === runId) stacks.push(exact);
  }
  requireProof(stacks.length <= 1, "RUN_STACK_AMBIGUOUS");
  const [stack] = stacks;
  if (!stack) return [];
  const repositories = [];
  const proveRepositories = async () => {
    repositories.length = 0;
    for (const { type, id, status } of await stackMembers(aws, stack.id)) {
      if (type !== "AWS::ECR::Repository" || !id || status === "DELETE_COMPLETE") continue;
      await pinScope(privileged, scope);
      const resourceArn = `arn:aws:ecr:${scope.region}:${scope.account}:repository/${id}`;
      const tags = readTags(tagsOf, (await privileged.call("ecr", "listTagsForResource", { resourceArn }))?.tags);
      requireProof(tags[runKey] === runId && tags[managerKey] === managerValue, "REPOSITORY_UNPROVEN");
      repositories.push(id);
    }
  };
  await proveRepositories();
  if (await deleteStack(aws, scope, stack, { running: true, repositoryBlocks: true, writer: privileged }) === "repository-blocked") {
    await proveRepositories();
    for (const repositoryName of repositories) {
      const images = await pages(privileged, "ecr", "describeImages", { repositoryName }, "imageDetails", "nextToken");
      const digests = [...new Set(images.map(({ imageDigest }) => imageDigest))];
      requireProof(digests.every((digest) => typeof digest === "string" && /^sha256:[0-9a-f]{64}$/u.test(digest)), "REPOSITORY_UNPROVEN");
      for (let start = 0; start < digests.length; start += 100) {
        const imageIds = digests.slice(start, start + 100).map((imageDigest) => ({ imageDigest }));
        const reply = await privileged.call("ecr", "batchDeleteImage", { repositoryName, imageIds });
        requireProof(Array.isArray(reply?.failures) && reply.failures.length === 0 && reply.imageIds?.length >= imageIds.length,
          "IMAGE_DELETE_UNVERIFIED");
      }
    }
    const failed = await readStack(aws, scope, stack.id);
    requireProof(failed?.state === "DELETE_FAILED", "STACK_CHANGED");
    await deleteStack(aws, scope, failed, { writer: privileged });
  }
  const removed = [{ kind: "stack", id: stack.id }];
  for (const { type, id, status } of await stackMembers(aws, stack.id)) {
    if (status !== "DELETE_SKIPPED" || !id) continue;
    const item = type === "AWS::EFS::FileSystem" ? await readFileSystem(aws, scope, id)
      : type === "AWS::Logs::LogGroup" ? await readLogGroup(aws, scope, logArn(scope, id)) : undefined;
    if (!item) continue;
    requireProof(owned(item) && item.tags[runKey] === runId, "NATIVE_CHANGED");
    await deleteOrphan(aws, scope, item, { exportTo, redact, exported, runId });
    removed.push({ kind: item.kind, id: item.id });
  }
  return removed;
}

// The application and job logs explain a failed secrets or health step. They are kept, redacted, before the group goes.
export async function exportLogEvents(aws, logGroup, { directory, redact = (text) => text }) {
  const events = await pages(aws, "logs", "filterLogEvents", { logGroupIdentifier: logGroup }, "events", "nextToken");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A bounded, collision-free name: the name's tail for the reader, a digest of the whole ARN for uniqueness.
  const tail = logGroup.slice(-48).replace(/[^A-Za-z0-9._-]/gu, "_");
  const path = join(directory, `log-events-${tail}-${createHash("sha256").update(logGroup).digest("hex").slice(0, 16)}.json`);
  // Each event's text is redacted before serialization: a secret inside a JSON-encoded message would otherwise survive in
  // its escaped form and be recoverable from the file.
  const text = events.map((event) => Object.fromEntries(Object.entries(event).map(([key, value]) =>
    [key, typeof value === "string" ? redact(value) : value])));
  await writeFile(path, redact(JSON.stringify({ logGroup, events: text }, null, 2)) + "\n", { mode: 0o600 });
  return path;
}

export async function deleteOrphan(aws, scope, receipt, { exportTo, redact, exported, runId } = {}) {
  await pinScope(aws, scope);
  for (const stack of await stackIndex(aws, scope)) {
    const members = await stackMembers(aws, stack.StackId);
    requireProof(!members.some(({ id, type, status }) => status !== "DELETE_COMPLETE" &&
      (receipt.kind === "efs" && type === "AWS::EFS::FileSystem" && id === receipt.id ||
        receipt.kind === "logs" && type === "AWS::Logs::LogGroup" && (id === receipt.name || id === receipt.id))),
    "NATIVE_STACK_MEMBER");
  }
  const parent = receipt.tags["aws:cloudformation:stack-id"];
  if (parent !== undefined) {
    const stack = await readStack(aws, scope, parent);
    requireProof(!stack || stack.state === "DELETE_COMPLETE", "NATIVE_PARENT_PRESENT");
  }
  const efs = receipt.kind === "efs";
  requireProof(efs || receipt.kind === "logs", "NATIVE_KIND_UNKNOWN");
  await assertNativeAttachments(aws, scope, receipt.kind, efs ? receipt.id : receipt.name);
  const read = efs ? readFileSystem : readLogGroup;
  await pinScope(aws, scope);
  const exact = await read(aws, scope, receipt.id);
  requireProof(unchanged(receipt, exact), "NATIVE_CHANGED");
  if (efs) {
    requireProof(exact.row.NumberOfMountTargets === 0 && exact.row.LifeCycleState === "available", "EFS_NOT_READY");
    await aws.call("efs", "deleteFileSystem", { FileSystemId: exact.id });
  } else {
    // Only this run's group is exported: the harness knows only this run's secrets to redact. An earlier run's group is
    // deleted as before. The export read the group for as long as it took, so the exact group is proved again before the delete.
    if (exportTo !== undefined && runId !== undefined && receipt.tags[runKey] === runId) {
      const path = await exportLogEvents(aws, exact.id, { directory: exportTo, redact });
      exported?.(path);
      await pinScope(aws, scope);
      requireProof(unchanged(receipt, await read(aws, scope, receipt.id)), "NATIVE_CHANGED");
    }
    await aws.call("logs", "deleteLogGroup", { logGroupName: exact.name });
  }
  await confirmDeletion("NATIVE_DELETE_UNVERIFIED", async () => {
    const current = await read(aws, scope, exact.id);
    requireProof(!current || current.birth === exact.birth, "NATIVE_REPLACED");
    return !current;
  });
}

function problem(id, operation) {
  const [message, remediation] = faults[id];
  return { code: "AWS_SWEEP_" + id, message, remediation, ...(operation && { operation }) };
}

function requestProblem(error, operation) {
  const status = error?.$metadata?.httpStatusCode;
  const name = typeof error?.name === "string" ? error.name : "";
  if (status === 429 || /^(?:Throttl|TooManyRequests|RequestLimitExceeded)/u.test(name)) return problem("THROTTLED", operation);
  if (status === 401 || status === 403 || /^(?:AccessDenied|Unauthorized)/u.test(name)) return problem("ACCESS_DENIED", operation);
  if (status === 404 || /NotFound/u.test(name)) return problem("NOT_FOUND_UNPROVEN", operation);
  return problem(operation.split(".")[1].startsWith("delete") ? "DELETE_REQUEST_UNVERIFIED" : "REQUEST_FAILED", operation);
}

function identify({ kind, id }) {
  return { kind, id };
}

export async function sweep(client, scope, { apply = false, now = Date.now(), runId, exportTo, redact, exported } = {}) {
  const result = { ok: false, mode: apply ? "apply" : "dry-run", inventoryComplete: false, removed: [], remaining: [] };
  let operation, sdkFailure, blocked;
  const aws = {
    region: client.region,
    async call(service, method, input) {
      operation = service + "." + method;
      sdkFailure = undefined;
      try { return await client.call(service, method, input); } catch (error) {
        sdkFailure = error;
        throw error;
      }
    },
  };
  try {
    await pinScope(aws, scope);
    const members = new Map();
    const items = [];
    for (const row of await stackIndex(aws, scope)) {
      const exact = await readStack(aws, scope, row.StackId);
      requireProof(exact && exact.state === row.StackStatus, "STACK_INVENTORY_CHANGED");
      items.push(exact);
      if (owned(exact)) members.set(exact.id, await stackMembers(aws, exact.id));
    }
    for (const row of await pages(aws, "efs", "describeFileSystems", {}, "FileSystems", "Marker", "NextMarker")) {
      items.push(fileSystem(scope, row));
    }
    for (const row of await pages(aws, "logs", "describeLogGroups", {}, "logGroups", "nextToken")) {
      items.push(await logGroup(aws, scope, row));
    }
    requireProof(new Set(items.map(({ kind, id }) => kind + ":" + id)).size === items.length, "INVENTORY_DUPLICATE");
    result.inventoryComplete = true;
    if (runId !== undefined) result.runResources = items.filter(({ tags }) => tags[runKey] === runId).map(identify);
    const eligible = items.filter(owned);
    for (const item of eligible) {
      const children = members.get(item.id)?.filter(({ type, id, status }) => billableKinds.has(type) &&
        typeof id === "string" && id && status !== "DELETE_COMPLETE").map(({ type, id }) => ({ type, id }));
      result.remaining.push({
        ...identify(item), reason: Date.parse(item.tags[expiryKey]) > now ? "unexpired" : "expired",
        ...(children?.length && { potentiallyBillable: children }),
      });
    }
    if (apply) {
      for (const item of eligible) {
        const report = result.remaining.find(({ kind, id }) => kind === item.kind && id === item.id);
        if (runId !== undefined && item.tags[runKey] === runId) {
          report.reason = "current-run";
          continue;
        }
        if (Date.parse(item.tags[expiryKey]) > now) continue;
        blocked = report;
        if (item.kind === "stack") await deleteStack(aws, scope, item);
        else await deleteOrphan(aws, scope, item, { exportTo, redact, exported, runId });
        blocked = undefined;
        result.removed.push(identify(item));
        result.remaining = result.remaining.filter((entry) => entry !== report);
      }
    }
    result.ok = true;
  } catch (error) {
    if (error instanceof SweepRefusal || error instanceof AwsScopeError) result.error = problem(error.message);
    else if (error instanceof AwsPageError) result.error = problem(error.message, operation);
    else if (operation && error === sdkFailure) result.error = requestProblem(error, operation);
    else result.error = problem("UNEXPECTED");
    if (blocked) blocked.reason = result.error.code;
  }
  return result;
}

if (entrypoint(import.meta.url)) {
  let result;
  try {
    const [flag, path, mode, ...extra] = process.argv.slice(2);
    requireProof(flag === "--config" && path && (mode === undefined || mode === "--apply") && extra.length === 0, "ARGS");
    const scope = await readConfig(path, false);
    let aws;
    try { aws = await createAws(scope, scope.fixtureProfile ?? scope.profile); } catch (error) {
      result = { ok: false, error: problem(error instanceof AwsScopeError ? error.message : "CREDENTIALS") };
    }
    result ??= await sweep(aws, scope, { apply: mode === "--apply" });
  } catch (error) {
    result = { ok: false, error: problem(error instanceof SweepRefusal ? error.message : "CONFIG") };
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.ok ? 0 : 1;
}

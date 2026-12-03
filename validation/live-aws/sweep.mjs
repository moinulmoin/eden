import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import {
  arnSuffix, createAws, entrypoint, expiryKey, isAwsError, managerKey, managerValue,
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

export function stackName(scope, id) {
  const match = stackArn.exec(arnSuffix(scope, "cloudformation", id, stackArn) ?? "");
  assert(match, "Stack ID is not in scope.");
  return match[1];
}

async function stackIndex(aws, scope) {
  const rows = await pages(aws, "cfn", "listStacks", {}, "StackSummaries");
  const ids = new Set();
  for (const row of rows) {
    assert(stackName(scope, row?.StackId) === row.StackName && typeof row.StackStatus === "string" && row.StackStatus &&
      !ids.has(row.StackId), "Incomplete or out-of-scope stack inventory.");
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
  assert(page.NextToken === undefined && Array.isArray(page.Stacks) && page.Stacks.length === 1);
  const row = page.Stacks[0];
  assert(row.StackId === id && row.StackName === name && typeof row.StackStatus === "string" &&
    Number.isFinite(row.CreationTime?.getTime()));
  return {
    kind: "stack", id, name, birth: row.CreationTime.getTime(), tags: tagsOf(row.Tags ?? []),
    changed: row.LastUpdatedTime?.getTime(), state: row.StackStatus, row,
  };
}

export async function stackMembers(aws, id) {
  const members = await pages(aws, "cfn", "listStackResources", { StackName: id }, "StackResourceSummaries");
  const seen = new Set();
  return members.map((member) => {
    const { LogicalResourceId: logical, PhysicalResourceId: physical, ResourceType: type, ResourceStatus: status } = member;
    assert(typeof logical === "string" && logical && !seen.has(logical) && typeof type === "string" && type &&
      typeof status === "string" && status, "Incomplete stack membership.");
    seen.add(logical);
    return { logical, type, id: physical, status };
  });
}

function fileSystem(scope, row) {
  assert(row && fsId.test(row.FileSystemId ?? "") && row.OwnerId === scope.account &&
    row.FileSystemArn === `arn:aws:elasticfilesystem:${scope.region}:${scope.account}:file-system/${row.FileSystemId}` &&
    Number.isFinite(row.CreationTime?.getTime()) && Number.isInteger(row.NumberOfMountTargets));
  return { kind: "efs", id: row.FileSystemId, birth: row.CreationTime.getTime(), tags: tagsOf(row.Tags), row };
}

export async function readFileSystem(aws, scope, id) {
  assert(typeof id === "string" && fsId.test(id));
  let page;
  try {
    page = await aws.call("efs", "describeFileSystems", { FileSystemId: id });
  } catch (error) {
    if (isAwsError(error, "FileSystemNotFound", 404) && refersTo(error, /\bfs-[0-9a-f]+\b/gu, id)) return null;
    throw error;
  }
  assert(page.NextMarker === undefined && Array.isArray(page.FileSystems) && page.FileSystems.length === 1);
  const item = fileSystem(scope, page.FileSystems[0]);
  assert(item.id === id);
  return item;
}

export function logArn(scope, name) {
  assert(typeof name === "string" && logName.test(name));
  return `arn:aws:logs:${scope.region}:${scope.account}:log-group:${name}`;
}

async function logGroup(aws, scope, row) {
  const id = logArn(scope, row.logGroupName);
  assert((row.logGroupArn ?? row.arn) === (row.logGroupArn === undefined ? id + ":*" : id) &&
    Number.isSafeInteger(row.creationTime) && row.creationTime > 0);
  const tags = tagObject((await aws.call("logs", "listTagsForResource", { resourceArn: id })).tags);
  return { kind: "logs", id, name: row.logGroupName, birth: row.creationTime, tags };
}

export async function readLogGroup(aws, scope, id) {
  const name = arnSuffix(scope, "logs", id, /^log-group:[.\-/_#a-zA-Z0-9]{1,512}$/u)?.slice("log-group:".length);
  assert(name);
  const rows = await pages(aws, "logs", "describeLogGroups", { logGroupIdentifiers: [name] }, "logGroups", "nextToken");
  if (!rows.length) return null;
  assert(rows.length === 1 && rows[0].logGroupName === name);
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

async function assertDrainedServices(aws, scope, members) {
  for (const { id } of members.filter(({ type }) => type === "AWS::ECS::Service")) {
    const suffix = arnSuffix(scope, "ecs", id, /^service\/[\w-]+\/[\w-]+$/u);
    assert(suffix, "The ECS service is out of scope.");
    const [, name] = suffix.split("/");
    const cluster = `arn:aws:ecs:${scope.region}:${scope.account}:cluster/${name}`;
    assert(members.some((member) => member.type === "AWS::ECS::Cluster" && (member.id === name || member.id === cluster)),
      "The ECS service's cluster is not in the stack.");
    const { services, failures } = await aws.call("ecs", "describeServices", { cluster, services: [id] });
    assert(Array.isArray(failures) && failures.length === 0 && services?.length === 1 &&
      services[0].serviceArn === id && services[0].clusterArn === cluster, "The exact ECS service could not be read.");
    const { desiredCount, runningCount, pendingCount, deployments } = services[0];
    if (desiredCount !== 0 || runningCount !== 0 || pendingCount !== 0 || !Array.isArray(deployments) ||
      deployments.some((item) => item.desiredCount !== 0 || item.runningCount !== 0 || item.pendingCount !== 0)) {
      throw new Error("The ECS service is not drained.", { cause: "service-not-drained" });
    }
  }
}

async function assertAlbAttachments(aws, scope, members) {
  const contains = (type, id) => members.some((member) => member.type === "AWS::ElasticLoadBalancingV2::" + type && member.id === id);
  for (const { id } of members.filter(({ type }) => type === "AWS::ElasticLoadBalancingV2::LoadBalancer")) {
    assert(arnSuffix(scope, "elasticloadbalancing", id, /^loadbalancer\/app\/[\w-]+\/[0-9a-f]+$/u));
    const listeners = await pages(aws, "elb", "describeListeners", { LoadBalancerArn: id }, "Listeners", "Marker", "NextMarker");
    const groups = await pages(aws, "elb", "describeTargetGroups", { LoadBalancerArn: id }, "TargetGroups", "Marker", "NextMarker");
    assert(groups.every(({ TargetGroupArn }) => contains("TargetGroup", TargetGroupArn)));
    for (const { ListenerArn, LoadBalancerArn } of listeners) {
      assert(LoadBalancerArn === id && contains("Listener", ListenerArn));
      const rules = await pages(aws, "elb", "describeRules", { ListenerArn }, "Rules", "Marker", "NextMarker");
      assert(rules.filter(({ IsDefault }) => IsDefault === true).length === 1 &&
        rules.every(({ RuleArn, IsDefault }) => contains("ListenerRule", RuleArn) ||
          IsDefault === true && typeof RuleArn === "string" && RuleArn.startsWith(ListenerArn.replace(":listener/", ":listener-rule/") + "/")));
    }
  }
  for (const { id } of members.filter(({ type }) => type === "AWS::ElasticLoadBalancingV2::TargetGroup")) {
    assert(arnSuffix(scope, "elasticloadbalancing", id, /^targetgroup\/[\w-]+\/[0-9a-f]+$/u));
    const health = await aws.call("elb", "describeTargetHealth", { TargetGroupArn: id });
    assert(Array.isArray(health.TargetHealthDescriptions), "The target health inventory is incomplete.");
    if (health.TargetHealthDescriptions.length > 0) {
      throw new Error("An ALB target group still has registered targets.", { cause: "service-not-drained" });
    }
  }
}

async function assertNativeAttachments(aws, scope, kind, id, members = []) {
  if (kind === "efs") {
    assert(typeof id === "string" && fsId.test(id));
    const mounts = await pages(aws, "efs", "describeMountTargets", { FileSystemId: id }, "MountTargets", "Marker", "NextMarker");
    const points = await pages(aws, "efs", "describeAccessPoints", { FileSystemId: id }, "AccessPoints");
    let replication;
    try {
      replication = await pages(aws, "efs", "describeReplicationConfigurations", { FileSystemId: id }, "Replications");
    } catch (error) {
      if (!isAwsError(error, "ReplicationNotFound", 404) || !refersTo(error, /\bfs-[0-9a-f]+\b/gu, id)) throw error;
      replication = [];
    }
    const contains = (type, physical) => typeof physical === "string" && members.some((member) =>
      member.type === type && member.id === physical && !["DELETE_COMPLETE", "DELETE_SKIPPED"].includes(member.status));
    assert(mounts.every(({ MountTargetId, FileSystemId }) => FileSystemId === id && contains("AWS::EFS::MountTarget", MountTargetId)) &&
      points.every(({ AccessPointId, FileSystemId }) => FileSystemId === id && contains("AWS::EFS::AccessPoint", AccessPointId)) &&
      !replication.length, "EFS has foreign attachments or replication.");
  } else {
    logArn(scope, id);
    const subscriptions = await pages(aws, "logs", "describeSubscriptionFilters", { logGroupName: id }, "subscriptionFilters", "nextToken");
    const metrics = await pages(aws, "logs", "describeMetricFilters", { logGroupName: id }, "metricFilters", "nextToken");
    assert(!subscriptions.length && !metrics.length, "The log group still has filters.");
  }
}

export async function deleteStack(aws, scope, receipt) {
  assert(deletableStacks.has(receipt.state), "The stack has work in progress or an unknown state.");
  await pinScope(aws, scope);
  const members = await stackMembers(aws, receipt.id);
  assert(members.every((member) => stackKinds.has(member.type)), "The stack has an unknown resource kind.");
  const active = members.filter(({ status }) => !["DELETE_COMPLETE", "DELETE_SKIPPED"].includes(status));
  await assertDrainedServices(aws, scope, active);
  await assertAlbAttachments(aws, scope, active);
  for (const { type, id } of active) {
    if (!id) continue;
    if (type === "AWS::EFS::FileSystem") await assertNativeAttachments(aws, scope, "efs", id, members);
    if (type === "AWS::Logs::LogGroup") await assertNativeAttachments(aws, scope, "logs", id);
  }
  const token = randomUUID();
  await pinScope(aws, scope);
  const exact = await readStack(aws, scope, receipt.id);
  assert(unchanged(receipt, exact) && exact.state === receipt.state && !exact.row.ParentId && !exact.row.RootId &&
    exact.row.EnableTerminationProtection !== true && exact.row.RoleARN === receipt.row.RoleARN, "Stack changed before deletion.");
  await aws.call("cfn", "deleteStack", { StackName: exact.id, ClientRequestToken: token });
  await until(async () => {
    const current = await readStack(aws, scope, exact.id);
    if (current?.state === "DELETE_FAILED") throw new Error("CloudFormation could not delete the stack.");
    if (current && current.state !== "DELETE_COMPLETE") return false;
    const events = await pages(aws, "cfn", "describeStackEvents", { StackName: exact.id }, "StackEvents");
    return events.some((event) => event.StackId === exact.id && event.PhysicalResourceId === exact.id &&
      event.ResourceType === "AWS::CloudFormation::Stack" && event.LogicalResourceId === exact.name &&
      event.ClientRequestToken === token && event.ResourceStatus === "DELETE_COMPLETE");
  }, { timeout: 45 * 60_000, interval: 5_000 });
  const deleted = await stackMembers(aws, exact.id);
  for (const { logical, type, id } of members) {
    if (!id) continue;
    const current = deleted.find((item) => item.logical === logical && item.type === type && item.id === id);
    assert(current?.status === "DELETE_COMPLETE" || current?.status === "DELETE_SKIPPED" &&
      (type === "AWS::EFS::FileSystem" || type === "AWS::Logs::LogGroup"), "A stack child has no deletion receipt.");
  }
}

export async function deleteOrphan(aws, scope, receipt) {
  await pinScope(aws, scope);
  for (const stack of await stackIndex(aws, scope)) {
    const members = await stackMembers(aws, stack.StackId);
    assert(!members.some(({ id, type, status }) => status !== "DELETE_COMPLETE" &&
      (receipt.kind === "efs" && type === "AWS::EFS::FileSystem" && id === receipt.id ||
        receipt.kind === "logs" && type === "AWS::Logs::LogGroup" && (id === receipt.name || id === receipt.id))),
    "A live stack still has this native resource.");
  }
  const parent = receipt.tags["aws:cloudformation:stack-id"];
  if (parent !== undefined) {
    const stack = await readStack(aws, scope, parent);
    assert(!stack || stack.state === "DELETE_COMPLETE", "The tagged parent stack is still present.");
  }
  const efs = receipt.kind === "efs";
  assert(efs || receipt.kind === "logs");
  await assertNativeAttachments(aws, scope, receipt.kind, efs ? receipt.id : receipt.name);
  const read = efs ? readFileSystem : readLogGroup;
  await pinScope(aws, scope);
  const exact = await read(aws, scope, receipt.id);
  assert(unchanged(receipt, exact), "Native resource changed before deletion.");
  if (efs) {
    assert(exact.row.NumberOfMountTargets === 0 && exact.row.LifeCycleState === "available");
    await aws.call("efs", "deleteFileSystem", { FileSystemId: exact.id });
  } else {
    await aws.call("logs", "deleteLogGroup", { logGroupName: exact.name });
  }
  await until(async () => {
    const current = await read(aws, scope, exact.id);
    assert(!current || current.birth === exact.birth, "A new resource took the deleted identity.");
    return !current;
  });
}

const faults = {
  CONFIG: ["Invalid sweep arguments or configuration.", "Pass --config with an allowlisted account, region and profile; add --apply only to delete."],
  SCOPE: ["AWS identity or region could not be pinned.", "Select the approved sandbox profile and region, remove overrides, and rerun dry-run."],
  INVENTORY: ["AWS inventory was incomplete or unreadable.", "Restore permissions and complete all pages in a dry run before deleting."],
  DELETE: ["Deletion safety or exact absence could not be proved.", "Inspect the exact remaining identities and tags; fix the reported checks and rerun dry-run."],
};

function problem(id) {
  const [message, remediation] = faults[id];
  return { code: "AWS_SWEEP_" + id, message, remediation };
}

function identify({ kind, id }) {
  return { kind, id };
}

export async function sweep(aws, scope, { apply = false, now = Date.now(), runId } = {}) {
  const result = { ok: false, mode: apply ? "apply" : "dry-run", inventoryComplete: false, removed: [], remaining: [] };
  let phase = "SCOPE";
  try {
    await pinScope(aws, scope);
    phase = "INVENTORY";
    const members = new Map();
    const items = [];
    for (const row of await stackIndex(aws, scope)) {
      const exact = await readStack(aws, scope, row.StackId);
      assert(exact && exact.state === row.StackStatus, "Stack changed during inventory.");
      items.push(exact);
      if (owned(exact)) members.set(exact.id, await stackMembers(aws, exact.id));
    }
    for (const row of await pages(aws, "efs", "describeFileSystems", {}, "FileSystems", "Marker", "NextMarker")) {
      items.push(fileSystem(scope, row));
    }
    for (const row of await pages(aws, "logs", "describeLogGroups", {}, "logGroups", "nextToken")) {
      items.push(await logGroup(aws, scope, row));
    }
    assert(new Set(items.map(({ kind, id }) => kind + ":" + id)).size === items.length, "Duplicate AWS inventory.");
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
      phase = "DELETE";
      for (const item of eligible) {
        const report = result.remaining.find(({ kind, id }) => kind === item.kind && id === item.id);
        if (runId !== undefined && item.tags[runKey] === runId) {
          report.reason = "current-run";
          continue;
        }
        if (Date.parse(item.tags[expiryKey]) > now) continue;
        report.reason = "deletion-unverified";
        try {
          if (item.kind === "stack") await deleteStack(aws, scope, item);
          else await deleteOrphan(aws, scope, item);
        } catch (error) {
          if (error.cause === "service-not-drained") report.reason = error.cause;
          throw error;
        }
        result.removed.push(identify(item));
        result.remaining = result.remaining.filter((entry) => entry !== report);
      }
    }
    result.ok = true;
  } catch {
    result.error = problem(phase);
  }
  return result;
}

if (entrypoint(import.meta.url)) {
  let result;
  try {
    const [flag, path, mode, ...extra] = process.argv.slice(2);
    assert(flag === "--config" && path && (mode === undefined || mode === "--apply") && extra.length === 0);
    const scope = await readConfig(path, false);
    let aws;
    try { aws = await createAws(scope, scope.fixtureProfile ?? scope.profile); } catch {
      result = { ok: false, error: problem("SCOPE") };
    }
    result ??= await sweep(aws, scope, { apply: mode === "--apply" });
  } catch {
    result = { ok: false, error: problem("CONFIG") };
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.ok ? 0 : 1;
}

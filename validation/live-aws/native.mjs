/* global Buffer */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { arnSuffix, EvidenceTimeout, isAwsError, pages, pinScope, refersTo, sameTags, tagsOf, until } from "./aws.mjs";
import { stackOutputs } from "./fixture.mjs";
import { bootGateMs } from "./probes.mjs";
import { logArn, readFileSystem, readLogGroup, readStack, stackMembers } from "./sweep.mjs";

export const manifestDigest = /^sha256:[0-9a-f]{64}$/u;
const ecsTask = /^task\/[\w-]+\/[0-9a-f]{32}$/u;
const ecsDefinition = /^task-definition\/[\w-]+:[1-9]\d*$/u;
const ecsCluster = /^cluster\/[\w-]+$/u;
const alb = /^loadbalancer\/app\/[\w-]+\/[0-9a-f]+$/u;
const rolePolicyName = /^[\w+=,.@-]{1,128}$/u;
const rolePolicyReference = /(?<=policy with name )[\w+=,.@-]+/gu;

function allTags(actual, expected) {
  return Object.entries(expected).every(([key, value]) => actual[key] === value);
}

export async function capture(aws, scope, d, expectedTags, name) {
  await pinScope(aws, scope);
  const stack = await readStack(aws, scope, d.stackId);
  assert(stack && ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(stack.state) &&
    allTags(stack.tags, { ...expectedTags, "dev.eden.manager": "eden", "dev.eden.provider": "aws", "dev.eden.name": name }));
  const out = stackOutputs(stack);
  const clusterName = arnSuffix(scope, "ecs", out.ClusterArn, ecsCluster)?.slice("cluster/".length);
  assert(clusterName && out.DesiredCount === "1" && out.OperationNonce);
  const members = (await stackMembers(aws, stack.id)).map((member) =>
    member.logical === "Cluster" && member.type === "AWS::ECS::Cluster" && member.id === clusterName
      ? { ...member, id: out.ClusterArn } : member);
  const byType = (type) => members.filter((member) => member.type === type);
  const member = (logical, type, id) => members.some((row) => row.logical === logical && row.type === type && row.id === id);
  const repository = arnSuffix(scope, "ecr", out.RepositoryArn, /^repository\/[a-z0-9._/-]+$/u)?.slice("repository/".length);
  assert(repository && member("Repository", "AWS::ECR::Repository", repository) &&
    out.RepositoryUri === `${scope.account}.dkr.ecr.${scope.region}.amazonaws.com/${repository}` &&
    member("Cluster", "AWS::ECS::Cluster", out.ClusterArn) &&
    arnSuffix(scope, "ecs", out.ServiceArn, /^service\/[\w-]+\/[\w-]+$/u) && member("Service", "AWS::ECS::Service", out.ServiceArn) &&
    out.ServiceArn.split("/").at(-2) === out.ClusterArn.split("/").at(-1) &&
    arnSuffix(scope, "ecs", d.taskDefinitionArn, ecsDefinition) && d.taskDefinitionArn === out.ServiceTaskDefinitionArn &&
    member("ServiceDefinition", "AWS::ECS::TaskDefinition", d.taskDefinitionArn) &&
    member("FileSystem", "AWS::EFS::FileSystem", out.FileSystemId) &&
    member("LogGroup", "AWS::Logs::LogGroup", out.LogGroupName) &&
    member("RuntimeSecret", "AWS::SecretsManager::Secret", out.RuntimeSecretArn) &&
    arnSuffix(scope, "elasticloadbalancing", out.TargetGroupArn, /^targetgroup\/[\w-]+\/[0-9a-f]+$/u) &&
    byType("AWS::ElasticLoadBalancingV2::TargetGroup").some((item) => item.id === out.TargetGroupArn) &&
    d.dns.record.value === out.AlbDnsName && out.AlbDnsName.endsWith(`.${scope.region}.elb.amazonaws.com`));
  assert(members.every(({ id }) => typeof id === "string" && id.length > 0));
  const balancers = byType("AWS::ElasticLoadBalancingV2::LoadBalancer");
  assert(balancers.length === 1 && arnSuffix(scope, "elasticloadbalancing", balancers[0].id, alb));
  const { LoadBalancers, NextMarker } = await aws.call("elb", "describeLoadBalancers", { LoadBalancerArns: [balancers[0].id] });
  assert(NextMarker === undefined && LoadBalancers?.length === 1 && LoadBalancers[0].LoadBalancerArn === balancers[0].id &&
    LoadBalancers[0].DNSName === out.AlbDnsName && LoadBalancers[0].Scheme === "internet-facing" && LoadBalancers[0].VpcId === scope.vpc);
  const efs = await readFileSystem(aws, scope, out.FileSystemId);
  const log = await readLogGroup(aws, scope, logArn(scope, out.LogGroupName));
  assert(efs && efs.row.Encrypted === true && log && allTags(efs.tags, expectedTags) && allTags(log.tags, expectedTags));
  const context = { stack, members, out, efs, log, repository, expectedTags, d };
  const active = await servingTask(aws, scope, context, { expected: d.taskArn });
  assert(active, "The reported task is not serving.");
  return { ...context, active };
}

export async function taskInventory(aws, scope, context, { allowPropagationMiss = false } = {}) {
  const { ClusterArn: cluster } = context.out;
  const desired = await pages(aws, "ecs", "listTasks", { cluster, desiredStatus: "RUNNING" }, "taskArns", "nextToken");
  const stopped = await pages(aws, "ecs", "listTasks", { cluster, desiredStatus: "STOPPED" }, "taskArns", "nextToken");
  assert(new Set(desired).size === desired.length && new Set(stopped).size === stopped.length);
  const receipt = [...new Set([...desired, ...stopped])];
  assert(receipt.every((arn) => arnSuffix(scope, "ecs", arn, ecsTask) &&
    arn.split("/").at(-2) === cluster.split("/").at(-1)));
  const tasks = [];
  let missing = false;
  for (let offset = 0; offset < receipt.length; offset += 100) {
    const batch = receipt.slice(offset, offset + 100);
    const result = await aws.call("ecs", "describeTasks", { cluster, tasks: batch, include: ["TAGS"] });
    assert(Array.isArray(result.failures) && Array.isArray(result.tasks));
    const replies = [...result.tasks.map(({ taskArn }) => taskArn), ...result.failures.map(({ arn }) => arn)];
    assert(replies.length === batch.length && new Set(replies).size === batch.length && replies.every((arn) => batch.includes(arn)));
    if (result.failures.length > 0) {
      assert(allowPropagationMiss && result.failures.every(({ reason }) => reason === "MISSING"),
        "The exact ECS task inventory could not be read.");
      missing = true;
    }
    for (const task of result.tasks) {
      assert(task.clusterArn === cluster && Array.isArray(task.tags) &&
        allTags(tagsOf(task.tags.map((tag) => ({ Key: tag?.key, Value: tag?.value }))), context.expectedTags));
      tasks.push(task);
    }
  }
  return missing ? null : tasks;
}

async function servingTask(aws, scope, context, { expected, tasks } = {}) {
  const { ClusterArn: cluster, ServiceArn: service, TargetGroupArn } = context.out;
  const described = await aws.call("ecs", "describeServices", { cluster, services: [service] });
  assert(described.failures?.length === 0 && described.services?.length === 1);
  const svc = described.services[0];
  assert(svc.serviceArn === service && svc.clusterArn === cluster && svc.taskDefinition === context.d.taskDefinitionArn);
  if (svc.status !== "ACTIVE" || svc.desiredCount !== 1 || svc.runningCount !== 1 || svc.pendingCount !== 0 ||
    svc.deployments?.length !== 1 || svc.deployments[0].status !== "PRIMARY" || svc.deployments[0].rolloutState !== "COMPLETED") return null;
  tasks ??= await taskInventory(aws, scope, context);
  const live = tasks.filter((task) => task.lastStatus !== "STOPPED");
  if (live.length !== 1 || live[0].lastStatus !== "RUNNING" || live[0].desiredStatus !== "RUNNING") return null;
  const [task] = live;
  if (expected && task.taskArn !== expected) return null;
  assert(task.group === "service:" + svc.serviceName && task.taskDefinitionArn === context.d.taskDefinitionArn &&
    task.containers?.find(({ name }) => name === "eve")?.imageDigest === context.d.imageDigest);
  const address = task.attachments?.find(({ type }) => type === "ElasticNetworkInterface")?.details
    ?.find(({ name }) => name === "privateIPv4Address")?.value;
  assert(typeof address === "string" && address);
  const health = await aws.call("elb", "describeTargetHealth", { TargetGroupArn });
  const targets = health.TargetHealthDescriptions;
  assert(Array.isArray(targets));
  if (targets.length !== 1 || targets[0].Target?.Id !== address || targets[0].Target?.Port !== 8080 ||
    targets[0].TargetHealth?.State !== "healthy") return null;
  return task;
}

// The proof window of a restart is the stack's own stop path, read from the stack before anything is stopped: ECS waits
// out the target group's deregistration delay before SIGTERM, the definition's stop timeout bounds the graceful stop, the
// boot gate bounds the replacement's start, the target group's health check bounds "healthy" after that, and a margin
// covers ECS's own scheduling latency. A constant shorter than that path (run 11: 360 s) fails a restart that happened.
export async function restartWindow(aws, scope, context) {
  const { TargetGroupArn } = context.out;
  const [{ Attributes }, { TargetGroups }] = await Promise.all([
    aws.call("elb", "describeTargetGroupAttributes", { TargetGroupArn }),
    aws.call("elb", "describeTargetGroups", { TargetGroupArns: [TargetGroupArn] }),
  ]);
  const [group] = TargetGroups ?? [];
  assert(group?.TargetGroupArn === TargetGroupArn, "The target group was not read.");
  const attributes = Object.fromEntries((Attributes ?? []).map(({ Key, Value }) => [Key, Value]));
  const seconds = (value, name) => {
    assert(typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 3600, `The target group's ${name} was not read.`);
    return value;
  };
  // The values are read, not assumed: a missing attribute or health setting stops the step before anything is stopped.
  const delay = attributes["deregistration_delay.timeout_seconds"];
  assert(typeof delay === "string" && /^\d{1,5}$/u.test(delay), "The target group's deregistration delay was not read.");
  const serving = await definition(aws, scope, context.d.taskDefinitionArn);
  const parts = {
    deregistrationDelayMs: Number(delay) * 1000,
    // ECS's own default when a container definition names no stop timeout is 30 seconds.
    stopTimeoutMs: Math.max(30, ...serving.containerDefinitions.map(({ stopTimeout }) => stopTimeout ?? 30)) * 1000,
    bootGateMs,
    healthMs: (seconds(group.HealthCheckIntervalSeconds, "health check interval") *
      seconds(group.HealthyThresholdCount, "healthy threshold") + seconds(group.HealthCheckTimeoutSeconds, "health check timeout")) * 1000,
    marginMs: 120_000,
  };
  return { ...parts, totalMs: Object.values(parts).reduce((sum, ms) => sum + ms, 0) };
}

export async function restart(aws, scope, context, { window } = {}) {
  await pinScope(aws, scope);
  const now = await readStack(aws, scope, context.stack.id);
  assert(now && now.birth === context.stack.birth && now.changed === context.stack.changed &&
    now.state === context.stack.state && sameTags(now.tags, context.stack.tags) &&
    stackOutputs(now).OperationNonce === context.out.OperationNonce);
  const old = await servingTask(aws, scope, context, { expected: context.active.taskArn });
  assert(old);
  const bound = window ?? await restartWindow(aws, scope, context);
  await pinScope(aws, scope);
  const reply = await aws.call("ecs", "stopTask", {
    cluster: context.out.ClusterArn, task: old.taskArn, reason: "Eden live harness controlled restart",
  });
  assert(reply.task?.taskArn === old.taskArn);
  return until(async () => {
    const tasks = await taskInventory(aws, scope, context, { allowPropagationMiss: true });
    if (!tasks?.some((task) => task.taskArn === old.taskArn && task.lastStatus === "STOPPED" && task.stopCode === "UserInitiated")) return false;
    const task = await servingTask(aws, scope, context, { tasks });
    return task && task.taskArn !== old.taskArn && task;
  }, { timeout: bound.totalMs, interval: 3000 });
}

export async function definition(aws, scope, id) {
  assert(arnSuffix(scope, "ecs", id, ecsDefinition));
  const response = await aws.call("ecs", "describeTaskDefinition", { taskDefinition: id, include: ["TAGS"] });
  assert(response.taskDefinition?.taskDefinitionArn === id && Array.isArray(response.taskDefinition.containerDefinitions) &&
    Array.isArray(response.tags));
  return { ...response.taskDefinition, tags: response.tags };
}

export async function localImage(aws, context) {
  const { images, failures } = await aws.call("ecr", "batchGetImage", {
    repositoryName: context.repository, imageIds: [{ imageDigest: context.d.imageDigest }],
  });
  assert(failures?.length === 0 && images?.length === 1 && images[0].repositoryName === context.repository &&
    images[0].imageId?.imageDigest === context.d.imageDigest && typeof images[0].imageManifest === "string");
  const bytes = images[0].imageManifest;
  assert("sha256:" + createHash("sha256").update(bytes).digest("hex") === context.d.imageDigest);
  const manifest = JSON.parse(bytes);
  assert(manifest.schemaVersion === 2 && Array.isArray(manifest.layers) && manifest.layers.length > 0 &&
    manifest.layers.every((layer) => manifestDigest.test(layer?.digest)) && manifestDigest.test(manifest.config?.digest));
  return manifest.config.digest;
}

// Eden removes the built image once the push is proved, so the image the secrets step inspects and scans is the pushed
// one: pulled back from the repository by digest under the fixture identity, through the validated engine endpoint. The
// registry entry is written by hand into a private Docker config inside scratch that names no credential helper, so the
// token cannot leave scratch through one. The config is removed in a finally that runs before anything else can throw, so
// it is gone before this returns on every path, and an image or digest reference the engine already held keeps its
// references: only what this pull added is removed, and absence is proved for an image that was not there before.
export async function pullPushedImage(aws, scope, cli, scratch, context, imageId) {
  await pinScope(aws, scope);
  assert(typeof cli.endpoint === "string" && /^unix:\/\//u.test(cli.endpoint), "The engine endpoint was not validated.");
  const registry = `${scope.account}.dkr.ecr.${scope.region}.amazonaws.com`;
  const reference = `${registry}/${context.repository}@${context.d.imageDigest}`;
  assert(await cli.free(scratch) >= 8 * 1024 ** 3, "The scratch volume has less than 8 GiB free before the image pull.");
  const { authorizationData } = await aws.call("ecr", "getAuthorizationToken", {});
  const token = authorizationData?.[0]?.authorizationToken ?? "";
  const [user, password] = Buffer.from(token, "base64").toString("utf8").split(":");
  assert(authorizationData?.length === 1 && authorizationData[0].proxyEndpoint === "https://" + registry &&
    user === "AWS" && typeof password === "string" && password.length >= 16, "The registry did not issue one login.");
  const shared = (await cli.docker.list("image")).has(imageId);
  const references = async () => new Set((await cli.docker.docker(
    ["image", "ls", "--digests", "--format", "{{.Repository}}@{{.Digest}}"], { env: cli.env },
  )).split("\n"));
  const referenceShared = (await references()).has(reference);
  const present = async () => (await cli.docker.list("image")).has(imageId);
  const remove = async () => {
    if (!referenceShared) await cli.docker.docker(["image", "rm", reference], { env: cli.env });
    if (!shared && !referenceShared && await present()) await cli.docker.docker(["image", "rm", "--no-prune", imageId], { env: cli.env });
    assert(shared || referenceShared || !(await present()), "The pulled image is still on the engine.");
  };
  const config = join(scratch, "pull-config");
  await mkdir(config, { mode: 0o700 });
  await writeFile(join(config, "config.json"), JSON.stringify({ auths: { [registry]: { auth: token } } }), { mode: 0o600 });
  let failure;
  try {
    await cli.docker.docker(["--host", cli.endpoint, "pull", reference], { env: { ...cli.env, DOCKER_CONFIG: config }, timeout: 20 * 60_000 });
  } catch (cause) {
    failure = cause;
  } finally {
    await rm(config, { recursive: true, force: true }).catch((cause) => {
      failure = failure === undefined ? cause : withSecondary(failure, cause);
    });
  }
  if (failure !== undefined && !shared && !referenceShared) {
    try {
      if (await present()) await remove();
    } catch (cause) {
      failure = withSecondary(failure, cause);
    }
  }
  if (failure) throw failure;
  return { reference, remove };
}

// The first failure stays the primary one; a second that happened while cleaning up after it is kept in its message.
export function withSecondary(primary, secondary) {
  return Object.assign(new Error(`${primary.message} Also: ${secondary.message}`, { cause: primary }), { name: primary.name });
}

function exactMissing(result, field, value) {
  return Array.isArray(result.failures) && result.failures.length === 1 &&
    result.failures[0].arn === value && result.failures[0].reason === "MISSING" &&
    Array.isArray(result[field]) && result[field].length === 0;
}

const absentReaders = {
  "AWS::EC2::SecurityGroup": ["ec2", "describeSecurityGroups", "GroupIds", "InvalidGroup.NotFound", 400, /\bsg-[0-9a-f]+\b/gu],
  "AWS::EC2::SecurityGroupEgress": ["ec2", "describeSecurityGroupRules", "SecurityGroupRuleIds", "InvalidSecurityGroupRuleId.NotFound", 400, /\bsgr-[0-9a-f]+\b/gu],
  "AWS::EC2::SecurityGroupIngress": ["ec2", "describeSecurityGroupRules", "SecurityGroupRuleIds", "InvalidSecurityGroupRuleId.NotFound", 400, /\bsgr-[0-9a-f]+\b/gu],
  "AWS::ECR::Repository": ["ecr", "describeRepositories", "repositoryNames", "RepositoryNotFoundException", 400, /(?<=repository with name ')[a-z0-9._/-]+(?=')/gu],
  "AWS::EFS::AccessPoint": ["efs", "describeAccessPoints", "AccessPointId", "AccessPointNotFound", 404, /\bfsap-[0-9a-f]+\b/gu],
  "AWS::EFS::MountTarget": ["efs", "describeMountTargets", "MountTargetId", "MountTargetNotFound", 404, /\bfsmt-[0-9a-f]+\b/gu],
  "AWS::ElasticLoadBalancingV2::LoadBalancer": ["elb", "describeLoadBalancers", "LoadBalancerArns", "LoadBalancerNotFound", 400],
  "AWS::ElasticLoadBalancingV2::TargetGroup": ["elb", "describeTargetGroups", "TargetGroupArns", "TargetGroupNotFound", 400],
  "AWS::ElasticLoadBalancingV2::Listener": ["elb", "describeListeners", "ListenerArns", "ListenerNotFound", 400],
  "AWS::ElasticLoadBalancingV2::ListenerRule": ["elb", "describeRules", "RuleArns", "RuleNotFound", 400],
  "AWS::IAM::Role": ["iam", "getRole", "RoleName", "NoSuchEntity", 404, /(?<=role with name )[\w+=,.@-]+/gu],
  "AWS::SecretsManager::Secret": ["secrets", "describeSecret", "SecretId", "ResourceNotFoundException", 400],
};
const arnReference = /\barn:aws:[^\s"']+/gu;

// IAM reads run under the deploy identity: the fixture identity carries no IAM permissions and is not widened.
async function nativeGone(aws, scope, context, { type, id }, privileged = aws) {
  if (type === "AWS::IAM::Role" || type === "AWS::IAM::RolePolicy") aws = privileged;
  if (type === "AWS::ECS::Cluster") {
    const result = await aws.call("ecs", "describeClusters", { clusters: [id] });
    return exactMissing(result, "clusters", id) || result.failures?.length === 0 &&
      result.clusters?.length === 1 && result.clusters[0].clusterArn === id && result.clusters[0].status === "INACTIVE";
  }
  if (type === "AWS::ECS::Service") {
    try {
      const result = await aws.call("ecs", "describeServices", { cluster: context.out.ClusterArn, services: [id] });
      return exactMissing(result, "services", id) || result.failures?.length === 0 && result.services?.length === 1 &&
        result.services[0].serviceArn === id && result.services[0].clusterArn === context.out.ClusterArn &&
        result.services[0].status === "INACTIVE";
    } catch (error) {
      if (!isAwsError(error, "ClusterNotFoundException", 400)) throw error;
      return nativeGone(aws, scope, context, { type: "AWS::ECS::Cluster", id: context.out.ClusterArn });
    }
  }
  if (type === "AWS::ECS::TaskDefinition") {
    const family = id.split("/").at(-1).split(":")[0];
    const active = await pages(aws, "ecs", "listTaskDefinitions", { familyPrefix: family, status: "ACTIVE" }, "taskDefinitionArns", "nextToken");
    assert(new Set(active).size === active.length && active.every((arn) =>
      arnSuffix(scope, "ecs", arn, ecsDefinition)?.startsWith("task-definition/" + family)));
    return !active.includes(id);
  }
  // CloudFormation names an inline policy `<policy>|<role>`; it is gone when a read of that pair is refused as missing.
  if (type === "AWS::IAM::RolePolicy") {
    const parts = id.split("|");
    assert(parts.length === 2 && parts.every((part) => rolePolicyName.test(part)));
    try {
      await aws.call("iam", "getRolePolicy", { RoleName: parts[1], PolicyName: parts[0] });
    } catch (error) {
      if ((isAwsError(error, "NoSuchEntity", 404) || isAwsError(error, "NoSuchEntityException", 404)) &&
          refersTo(error, rolePolicyReference, parts[0])) return true;
      throw error;
    }
    return false;
  }
  const probe = absentReaders[type];
  assert(probe, "A native resource kind has no absence probe.");
  const [service, operation, key, code, status, reference = arnReference] = probe;
  try {
    await aws.call(service, operation, { [key]: /(?:[iI]ds|[nN]ames|Arns)$/u.test(key) ? [id] : id });
  } catch (error) {
    if ((isAwsError(error, code, status) || isAwsError(error, code + "Exception", status)) &&
      refersTo(error, reference, id)) return true;
    throw error;
  }
  return false;
}

// Every member that is still there after its wait is named on the error (`survivors`), so cleanup lists what it must.
export async function proveDestroyed(aws, scope, contexts, { timeout = 45_000, privileged = aws } = {}) {
  const last = contexts.at(-1);
  await pinScope(aws, scope);
  assert((await readStack(aws, scope, last.stack.id))?.state === "DELETE_COMPLETE",
    "The exact stack has no DELETE_COMPLETE receipt.");
  const all = new Map(contexts.flatMap((context) => context.members)
    .filter(({ type }) => !["AWS::EFS::FileSystem", "AWS::Logs::LogGroup"].includes(type))
    .map((member) => [member.type + ":" + member.id, member]));
  const survivors = [];
  for (const member of all.values()) {
    try {
      await until(() => nativeGone(aws, scope, last, member, privileged), { timeout });
    } catch (error) {
      if (!(error instanceof EvidenceTimeout)) throw error;
      survivors.push({ kind: "native", type: member.type, logical: member.logical, id: member.id });
    }
  }
  if (survivors.length) {
    throw Object.assign(new Error(`Native absence is not proved for ${survivors.map(({ logical }) => logical).join(", ")}.`), { survivors });
  }
  const efs = await readFileSystem(aws, scope, last.efs.id);
  const log = await readLogGroup(aws, scope, last.log.id);
  assert(efs?.birth === last.efs.birth && log?.birth === last.log.birth &&
    sameTags(efs.tags, last.efs.tags) && sameTags(log.tags, last.log.tags));
  return { efs, log };
}

// Every absence reader a later step depends on, exercised now under the identity that will call it, against the account
// as it is: each read names a resource that cannot exist and must be refused as missing, never as denied, so no reader is
// first tried live at minute 100 (run 11: the IAM reads were refused under the fixture identity after the destroy).
export async function proveReaders(aws, privileged, scope) {
  await Promise.all([pinScope(aws, scope), pinScope(privileged, scope)]);
  const { account, region } = scope;
  const none = "eden-live-absent-reader";
  // Well-formed ids of resources that cannot exist: AWS answers "not found" only for a well-formed id, and EC2 accepts
  // only ids in its own encoding (a former run's security group id with its last digit changed holds that encoding).
  const hex = "fedcba9876543210";
  const long = (prefix) => `${prefix}-${hex}f`;
  const securityGroup = "sg-00703b38a4671f7a7";
  const elb = (kind) => `arn:aws:elasticloadbalancing:${region}:${account}:${kind}/${none}/${hex}`;
  const listener = elb("listener/app");
  const members = [
    { type: "AWS::EC2::SecurityGroup", id: securityGroup },
    { type: "AWS::EC2::SecurityGroupEgress", id: long("sgr") },
    { type: "AWS::EC2::SecurityGroupIngress", id: long("sgr") },
    { type: "AWS::ECR::Repository", id: none },
    { type: "AWS::EFS::AccessPoint", id: long("fsap") },
    { type: "AWS::EFS::MountTarget", id: long("fsmt") },
    { type: "AWS::ElasticLoadBalancingV2::LoadBalancer", id: elb("loadbalancer/app") },
    { type: "AWS::ElasticLoadBalancingV2::TargetGroup", id: elb("targetgroup") },
    { type: "AWS::ElasticLoadBalancingV2::Listener", id: `${listener}/${hex}` },
    { type: "AWS::ElasticLoadBalancingV2::ListenerRule", id: `${elb("listener-rule/app")}/${hex}/${hex}` },
    // Inside the deploy policy's role names, eden-*-execution and eden-*-task, so a denial there is a real refusal.
    { type: "AWS::IAM::Role", id: `${none}-task`, deploy: true },
    { type: "AWS::IAM::RolePolicy", id: `${none}|${none}-task`, deploy: true },
    { type: "AWS::SecretsManager::Secret", id: `arn:aws:secretsmanager:${region}:${account}:secret:${none}` },
    { type: "AWS::ECS::Cluster", id: `arn:aws:ecs:${region}:${account}:cluster/${none}` },
    { type: "AWS::ECS::Service", id: `arn:aws:ecs:${region}:${account}:service/${none}/${none}` },
    { type: "AWS::ECS::TaskDefinition", id: `arn:aws:ecs:${region}:${account}:task-definition/${none}:1` },
  ];
  const context = { out: { ClusterArn: `arn:aws:ecs:${region}:${account}:cluster/${none}` } };
  for (const member of members) {
    const identity = member.deploy ? "deploy" : "fixture";
    let gone;
    try {
      gone = await nativeGone(member.deploy ? privileged : aws, scope, context, member);
    } catch (error) {
      throw new Error(`${member.type} absence read under the ${identity} identity did not answer as missing: ${error.name}.`);
    }
    assert(gone === true, `${member.type} absence read under the ${identity} identity did not prove a resource that cannot exist absent.`);
  }
  assert(await readFileSystem(aws, scope, long("fs")) === null &&
    await readLogGroup(aws, scope, `arn:aws:logs:${region}:${account}:log-group:/eden/live/${none}`) === null,
  "The retained-member reads did not answer as missing.");
  // The readers the later steps use on resources that will exist: the retained log group's tags and events, the fixture
  // database, the target group's health, the serving definition, the runtime secret, and the registry login of the pull.
  // The fixture identity may read secret values only under the fixture's own secret prefix, so that probe stays inside it.
  const fixtureSecret = `arn:aws:secretsmanager:${region}:${account}:secret:rds!${none}-AbCdEf`;
  const missing = [
    ["logs", "listTagsForResource", { resourceArn: `arn:aws:logs:${region}:${account}:log-group:/eden/live/${none}` }, "ResourceNotFoundException", 400, aws, "fixture"],
    ["logs", "filterLogEvents", { logGroupIdentifier: `/eden/live/${none}` }, "ResourceNotFoundException", 400, aws, "fixture"],
    ["rds", "describeDBInstances", { DBInstanceIdentifier: none }, "DBInstanceNotFound", 404, aws, "fixture"],
    ["elb", "describeTargetHealth", { TargetGroupArn: elb("targetgroup") }, "TargetGroupNotFound", 400, aws, "fixture"],
    ["ecs", "describeTaskDefinition", { taskDefinition: `arn:aws:ecs:${region}:${account}:task-definition/${none}:1` }, "ClientException", 400, aws, "fixture"],
    ["secrets", "getSecretValue", { SecretId: fixtureSecret }, "ResourceNotFoundException", 400, aws, "fixture"],
  ];
  for (const [service, operation, input, code, status, client, identity] of missing) {
    try {
      await client.call(service, operation, input);
    } catch (error) {
      // SDKs name a modelled fault with its own suffix: Exception, Fault, or none.
      if ([code, code + "Exception", code + "Fault"].some((name) => isAwsError(error, name, status))) continue;
      throw new Error(`${operation} under the ${identity} identity did not answer ${code}: ${error.name}.`);
    }
    throw new Error(`${operation} under the ${identity} identity answered for a resource that cannot exist.`);
  }
  const { authorizationData } = await aws.call("ecr", "getAuthorizationToken", {});
  assert(authorizationData?.length === 1 && typeof authorizationData[0].authorizationToken === "string",
    "The registry login under the fixture identity did not answer.");
  return [...members.map(({ type }) => type), ...missing.map(([, operation]) => operation), "getAuthorizationToken"];
}

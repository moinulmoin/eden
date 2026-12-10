import { expect, test, vi } from "vitest";

import { proveAwsNamesFree, proveAwsNativeAbsence } from "../src/eve-aws-absence.js";
import { AwsRequestFailure, type AwsData, type AwsRead } from "../src/eve-aws-api.js";
import type { AwsConfig } from "../src/eve-aws-config.js";
import { awsResourceNames } from "../src/eve-aws-contract.js";
import type { AwsNativeIdentity, AwsTombstone } from "../src/eve-aws-state.js";

const selector = { environment: "preview", name: "absence-test", instance: "11111111-1111-4111-8111-111111111111" } as const;
const config: AwsConfig = {
  account: "123456789012", region: "us-east-1", vpc: "vpc-11223344", hostname: "eve.example.test",
  subnets: ["subnet-11223344", "subnet-55667788"],
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
const names = awsResourceNames(selector);
const creation = "2026-12-03T11:12:38.000Z";
const arn = (service: string, path: string) => `arn:aws:${service}:${config.region}:${config.account}:${path}`;
const elbArn = (path: string) => arn("elasticloadbalancing", path);
const clusterArn = arn("ecs", `cluster/${names.cluster}`);
const serviceArn = arn("ecs", `service/${names.cluster}/${names.service}`);
const definitionArn = arn("ecs", `task-definition/${names.serviceFamily}:1`);
const taskArn = arn("ecs", `task/${names.cluster}/${"1".repeat(32)}`);
const secretArn = arn("secretsmanager", `secret:${names.secret}-abc123`);
const albPath = `app/${names.loadBalancer}/${"a".repeat(16)}`;
const listenerPath = `${albPath}/${"b".repeat(16)}`;
const albArn = elbArn(`loadbalancer/${albPath}`);
const listenerArn = elbArn(`listener/${listenerPath}`);
const fsId = "fs-11223344";
const taskSg = "sg-11223344";
const refused = { code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.stringContaining("retry") };
const secretAbsent = async () => undefined;

const tombstone: AwsTombstone = {
  deleted: [
    { kind: "AWS::ECR::Repository", logicalId: "Repository", id: names.repository, birth: { createdAt: creation } },
    { kind: "AWS::ECS::Cluster", logicalId: "Cluster", id: names.cluster },
    { kind: "AWS::ECS::Service", logicalId: "Service", id: serviceArn, parentId: clusterArn },
    { kind: "AWS::IAM::Role", logicalId: "ExecutionRole", id: names.executionRole },
    { kind: "AWS::IAM::Role", logicalId: "TaskRole", id: names.taskRole },
    { kind: "AWS::IAM::RolePolicy", logicalId: "TaskMountPolicy", id: `eden-sessions|${names.taskRole}`, parentId: names.taskRole },
    { kind: "AWS::SecretsManager::Secret", logicalId: "RuntimeSecret", id: secretArn },
    { kind: "AWS::EC2::SecurityGroup", logicalId: "TaskSecurityGroup", id: taskSg, parentId: config.vpc },
    { kind: "AWS::EC2::SecurityGroup", logicalId: "AlbSecurityGroup", id: "sg-55667788", parentId: config.vpc },
    { kind: "AWS::EC2::SecurityGroup", logicalId: "EfsSecurityGroup", id: "sg-99aabbcc", parentId: config.vpc },
    { kind: "AWS::EC2::SecurityGroupIngress", logicalId: "TaskIngress", id: "sgr-11223344", parentId: taskSg },
    { kind: "AWS::EFS::AccessPoint", logicalId: "AccessPoint", id: "fsap-11223344", parentId: fsId },
    { kind: "AWS::EFS::MountTarget", logicalId: "MountA", id: "fsmt-11223344", parentId: fsId },
    { kind: "AWS::EFS::MountTarget", logicalId: "MountB", id: "fsmt-55667788", parentId: fsId },
    { kind: "AWS::ElasticLoadBalancingV2::LoadBalancer", logicalId: "Alb", id: albArn },
    { kind: "AWS::ElasticLoadBalancingV2::TargetGroup", logicalId: "TargetGroup", id: elbArn(`targetgroup/${names.targetGroup}/${"c".repeat(16)}`) },
    { kind: "AWS::ElasticLoadBalancingV2::Listener", logicalId: "Listener", id: listenerArn, parentId: albArn },
    { kind: "AWS::ElasticLoadBalancingV2::ListenerRule", logicalId: "Route", id: elbArn(`listener-rule/${listenerPath}/${"d".repeat(16)}`), parentId: listenerArn },
  ],
  retained: [
    { kind: "AWS::EFS::FileSystem", logicalId: "FileSystem", id: fsId, birth: { createdAt: creation } },
    { kind: "AWS::Logs::LogGroup", logicalId: "LogGroup", id: names.logGroup, birth: { createdAt: creation } },
    { kind: "AWS::ECS::TaskDefinition", logicalId: "ServiceDefinition", id: definitionArn, birth: { createdAt: creation } },
    { kind: "AWS::ECS::Task", logicalId: "Task1", id: taskArn, parentId: clusterArn, birth: { createdAt: creation } },
  ],
};

function failure(code: string, message: string): never {
  throw new AwsRequestFailure(Object.assign(new Error(message), { name: code }));
}

function logGroup(name: string, creationTime = Date.parse(creation)): AwsData {
  return { logGroupName: name, logGroupArn: arn("logs", `log-group:${name}`), creationTime };
}

const stoppedTask = {
  taskArn, clusterArn, taskDefinitionArn: definitionArn, lastStatus: "STOPPED", desiredStatus: "STOPPED", createdAt: new Date(creation),
};

const inactiveDefinition = {
  taskDefinitionArn: definitionArn, status: "INACTIVE", family: names.serviceFamily, revision: 1, registeredAt: new Date(creation),
  containerDefinitions: [{ image: `${config.account}.dkr.ecr.${config.region}.amazonaws.com/${names.repository}@sha256:${"e".repeat(64)}` }],
};

function response(action: string, input: Readonly<AwsData>): AwsData {
  switch (action) {
    case "DescribeRepositories":
      expect(input).toEqual({ registryId: config.account, repositoryNames: [names.repository] });
      return failure("RepositoryNotFoundException", `The repository with name '${names.repository}' does not exist in the registry with id '${config.account}'`);
    case "GetRole":
      expect([names.executionRole, names.taskRole]).toContain(input.RoleName);
      return failure(input.RoleName === names.executionRole ? "NoSuchEntityException" : "NoSuchEntity",
        `The role with name ${String(input.RoleName)} cannot be found.`);
    case "DescribeClusters":
      expect(input).toEqual({ clusters: [clusterArn] });
      return { clusters: [{ clusterArn, clusterName: names.cluster, status: "INACTIVE" }], failures: [] };
    case "DescribeServices":
      expect(input).toEqual({ cluster: clusterArn, services: [serviceArn] });
      return { failures: [{ arn: serviceArn, reason: "MISSING" }], services: [] };
    case "DescribeTasks":
      expect(input).toEqual({ cluster: clusterArn, tasks: [taskArn] });
      return { tasks: [stoppedTask], failures: [] };
    case "DescribeTaskDefinition":
      expect(input).toEqual({ taskDefinition: definitionArn });
      return { taskDefinition: inactiveDefinition };
    case "ListTaskDefinitions":
      expect([names.serviceFamily, names.connectivityFamily, names.migrationFamily]).toContain(input.familyPrefix);
      expect(["ACTIVE", "INACTIVE"]).toContain(input.status);
      return { taskDefinitionArns: input.familyPrefix === names.serviceFamily && input.status === "INACTIVE" ? [definitionArn] : [] };
    case "DescribeFileSystems":
      expect(input).toEqual({ FileSystemId: fsId });
      return { FileSystems: [{ FileSystemId: fsId, FileSystemArn: arn("elasticfilesystem", `file-system/${fsId}`),
        OwnerId: config.account, LifeCycleState: "available", CreationTime: new Date(creation) }] };
    case "DescribeAccessPoints":
      expect(input).toEqual({ FileSystemId: fsId });
      return { AccessPoints: [] };
    case "DescribeMountTargets":
      expect(input).toEqual({ FileSystemId: fsId });
      return { MountTargets: [] };
    case "DescribeLogGroups":
      expect(input).toEqual({ logGroupNamePrefix: names.logGroup });
      return { logGroups: [logGroup(names.logGroup)] };
    case "DescribeSecurityGroups":
      return { SecurityGroups: [] };
    case "DescribeSecurityGroupRules":
      expect(input).toEqual({ Filters: [{ Name: "security-group-rule-id", Values: ["sgr-11223344"] }] });
      return { SecurityGroupRules: [] };
    case "DescribeLoadBalancers":
      return { LoadBalancers: [] };
    case "DescribeTargetGroups":
      return { TargetGroups: [] };
    default:
      throw new Error(`Unexpected fixture action: ${action}`);
  }
}

function reader(reply?: (action: string, input: Readonly<AwsData>) => AwsData | undefined) {
  return vi.fn<AwsRead>(async (action, input) => reply?.(action, input) ?? response(action, input));
}

test("proves only exact target names free, following the final page without treating a prefix match as occupied", async () => {
  const read = reader((action, input) => {
    if (action === "DescribeLogGroups") {
      return input.nextToken === "log-2"
        ? { logGroups: [logGroup(`${names.logGroup}-unrelated`)] }
        : { logGroups: [], nextToken: "log-2" };
    }
    if (action === "DescribeLoadBalancers") {
      const other = `${names.loadBalancer}-2`;
      return input.Marker === "lb-2"
        ? { LoadBalancers: [{ LoadBalancerName: other, LoadBalancerArn: elbArn(`loadbalancer/app/${other}/${"f".repeat(16)}`) }] }
        : { LoadBalancers: [], NextMarker: "lb-2" };
    }
    return undefined;
  });
  const checkSecret = vi.fn<(name: string, arn?: string) => Promise<void>>().mockResolvedValue(undefined);
  await expect(proveAwsNamesFree(config, selector, read, checkSecret)).resolves.toBeUndefined();
  expect(checkSecret.mock.calls).toEqual([[names.secret]]);
  expect(read).toHaveBeenCalledWith("DescribeSecurityGroups", { Filters: [
    { Name: "vpc-id", Values: [config.vpc] },
    { Name: "group-name", Values: [names.albSecurityGroup, names.taskSecurityGroup, names.efsSecurityGroup] },
  ] });
  expect(read).toHaveBeenCalledWith("DescribeLogGroups", { logGroupNamePrefix: names.logGroup, nextToken: "log-2" });
  expect(read).toHaveBeenCalledWith("DescribeLoadBalancers", { Marker: "lb-2" });
});

test.each([
  ["an occupied log name on the last page", { logGroups: [logGroup(names.logGroup)] }],
  ["a repeated token", { logGroups: [], nextToken: "log-2" }],
  ["a malformed token", { logGroups: [], nextToken: 2 }],
  ["an omitted list", {}],
  ["an out-of-scope ARN", { logGroups: [{ ...logGroup(names.logGroup), logGroupArn: "arn:aws:logs:us-west-1:123456789012:log-group:wrong" }] }],
] as const)("refuses name absence with %s", async (_label, lastPage) => {
  const read = reader((action, input) => action === "DescribeLogGroups"
    ? input.nextToken === "log-2" ? lastPage : { logGroups: [], nextToken: "log-2" }
    : undefined);
  await expect(proveAwsNamesFree(config, selector, read, secretAbsent)).rejects.toMatchObject(refused);
});

test.each([
  ["a generic ECR error", "DescribeRepositories", "NotFound", "fixture-untrusted-input"],
  ["an ECR miss for the wrong registry", "DescribeRepositories", "RepositoryNotFoundException",
    `The repository with name '${names.repository}' does not exist in the registry with id '999999999999'`],
  ["an IAM miss for the other role", "GetRole", "NoSuchEntity", `The role with name ${names.taskRole} cannot be found.`],
] as const)("refuses %s as exact name evidence without exposing the provider reply", async (_label, action, code, message) => {
  const read = reader((name) => name === action ? failure(code, message) : undefined);
  await expect(proveAwsNamesFree(config, selector, read, secretAbsent)).rejects.toMatchObject({
    ...refused, message: expect.not.stringContaining("fixture-untrusted-input"),
  });
});

test("proves all template deletions and exact surviving data and ECS metadata", async () => {
  const read = reader();
  const checkSecret = vi.fn<(name: string, arn?: string) => Promise<void>>().mockResolvedValue(undefined);
  await expect(proveAwsNativeAbsence(config, selector, read, tombstone, checkSecret)).resolves.toBeUndefined();
  expect(checkSecret.mock.calls).toEqual([[names.secret, secretArn]]);
  for (const id of ["sg-11223344", "sg-55667788", "sg-99aabbcc"]) {
    expect(read).toHaveBeenCalledWith("DescribeSecurityGroups", { Filters: [{ Name: "group-id", Values: [id] }] });
  }
});

test("never accepts an ECS MISSING result or an inactive result for another ID", async () => {
  const foreignArn = arn("ecs", "service/another-cluster/another-service");
  for (const result of [
    { failures: [{ arn: foreignArn, reason: "MISSING" }], services: [] },
    { failures: [], services: [{ clusterArn, serviceArn: foreignArn, serviceName: names.service, status: "INACTIVE" }] },
    { failures: [], services: [] },
  ]) {
    const read = reader((action) => action === "DescribeServices" ? result : undefined);
    await expect(proveAwsNativeAbsence(config, selector, read, tombstone, secretAbsent)).rejects.toMatchObject(refused);
  }
});

test("does not substitute a generic cluster error for exact ECS service evidence", async () => {
  const read = reader((action) => action === "DescribeServices" ? failure("ClusterNotFoundException", "Cluster not found.") : undefined);
  await expect(proveAwsNativeAbsence(config, selector, read, tombstone, secretAbsent)).rejects.toMatchObject(refused);
});

test("can prove a nested service absent when the exact cluster is gone and the recorded stopped task metadata has expired", async () => {
  const read = reader((action) => {
    if (action === "DescribeClusters") return { failures: [{ arn: clusterArn, reason: "MISSING" }] };
    if (action === "DescribeTasks") return { failures: [{ arn: taskArn, reason: "MISSING" }] };
    return undefined;
  });
  await expect(proveAwsNativeAbsence(config, selector, read, tombstone, secretAbsent)).resolves.toBeUndefined();
  expect(read).not.toHaveBeenCalledWith("DescribeServices", expect.anything());
});

test.each([
  ["another stopped task", "DescribeTasks", { tasks: [{ ...stoppedTask, taskArn: `${taskArn.slice(0, -1)}2` }] }],
  ["unproved task metadata expiration", "DescribeTasks", { tasks: [], failures: [] }],
  ["an active task", "DescribeTasks", { tasks: [{ ...stoppedTask, lastStatus: "RUNNING" }] }],
  ["another inactive revision", "DescribeTaskDefinition", { taskDefinition: { ...inactiveDefinition, taskDefinitionArn: `${definitionArn}0` } }],
  ["an active revision", "DescribeTaskDefinition", { taskDefinition: { ...inactiveDefinition, status: "ACTIVE" } }],
  ["a malformed image digest", "DescribeTaskDefinition", { taskDefinition: { ...inactiveDefinition, containerDefinitions: [{ image: "fixture:latest" }] } }],
  ["another retained file system", "DescribeFileSystems", { FileSystems: [{
    FileSystemId: "fs-55667788", FileSystemArn: arn("elasticfilesystem", "file-system/fs-55667788"),
    OwnerId: config.account, LifeCycleState: "available", CreationTime: new Date(creation),
  }] }],
  ["a recreated log group", "DescribeLogGroups", { logGroups: [logGroup(names.logGroup, Date.parse(creation) + 1)] }],
  ["an unreadable log birth", "DescribeLogGroups", { logGroups: [{ ...logGroup(names.logGroup), creationTime: "2026-02-30" }] }],
] as const)("refuses retained evidence from %s", async (_label, action, reply) => {
  const read = reader((name) => name === action ? reply : undefined);
  await expect(proveAwsNativeAbsence(config, selector, read, tombstone, secretAbsent)).rejects.toMatchObject(refused);
});

test("refuses unreadable revision metadata instead of assuming it expired", async () => {
  const read = reader((action) => action === "DescribeTaskDefinition" ? failure("ClientException", "Unable to describe task definition.") : undefined);
  await expect(proveAwsNativeAbsence(config, selector, read, tombstone, secretAbsent)).rejects.toMatchObject(refused);
});

test("accepts expired task definition metadata only after both exact family lists complete", async () => {
  const read = reader((action) => action === "ListTaskDefinitions" ? { taskDefinitionArns: [] } : undefined);
  await expect(proveAwsNativeAbsence(config, selector, read, tombstone, secretAbsent)).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledWith("ListTaskDefinitions", { familyPrefix: names.serviceFamily, status: "ACTIVE" });
  expect(read).toHaveBeenCalledWith("ListTaskDefinitions", { familyPrefix: names.serviceFamily, status: "INACTIVE" });
  expect(read).not.toHaveBeenCalledWith("DescribeTaskDefinition", expect.anything());
});

test("refuses name absence when an active task revision is on the last page", async () => {
  const read = reader((action, input) => action === "ListTaskDefinitions" && input.familyPrefix === names.serviceFamily
    ? input.nextToken === "revision-2" ? { taskDefinitionArns: [definitionArn] } : { taskDefinitionArns: [], nextToken: "revision-2" }
    : action === "DescribeLogGroups" ? { logGroups: [] } : undefined);
  await expect(proveAwsNamesFree(config, selector, read, secretAbsent)).rejects.toMatchObject(refused);
  expect(read).toHaveBeenCalledWith("ListTaskDefinitions", { familyPrefix: names.serviceFamily, status: "ACTIVE", nextToken: "revision-2" });
});

test("refuses a mount target that survives on the final page of the exact file system", async () => {
  const read = reader((action, input) => action === "DescribeMountTargets"
    ? input.Marker === "mount-2"
      ? { MountTargets: [{ MountTargetId: "fsmt-55667788", FileSystemId: fsId, OwnerId: config.account }] }
      : { MountTargets: [], NextMarker: "mount-2" }
    : undefined);
  await expect(proveAwsNativeAbsence(config, selector, read, tombstone, secretAbsent)).rejects.toMatchObject(refused);
  expect(read).toHaveBeenCalledWith("DescribeMountTargets", { FileSystemId: fsId, Marker: "mount-2" });
});

test.each([
  [{ logicalId: "Unknown", kind: "AWS::EC2::Instance", id: "i-11223344" }, false],
  [{ logicalId: "Unknown", kind: "AWS::EC2::Instance", id: "i-11223344" }, true],
  [{ logicalId: "Route", kind: "AWS::ElasticLoadBalancingV2::ListenerRule", id: elbArn(`listener-rule/${albPath}/${"9".repeat(16)}/${"d".repeat(16)}`) }, false],
  [{ logicalId: "LogGroup", kind: "AWS::Logs::LogGroup", id: names.logGroup, birth: { createdAt: "2026-02-30T00:00:00.000Z" } }, true],
] satisfies [AwsNativeIdentity, boolean][])("refuses unsupported, malformed or unbound tombstone entry %j", async (entry, retained) => {
  const read = reader();
  const evidence = retained ? { ...tombstone, retained: [entry] } : {
    ...tombstone, deleted: [...tombstone.deleted.filter((resource) => resource.logicalId !== entry.logicalId), entry],
  };
  await expect(proveAwsNativeAbsence(config, selector, read, evidence, secretAbsent)).rejects.toMatchObject(refused);
});

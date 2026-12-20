/* global Buffer */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { promisify } from "node:util";
import { expiryKey, harnessTags, managerKey, managerValue, runKey } from "./aws.mjs";
import { assertCleanRecords } from "../live-docker/secrets.mjs";
import { proveReaders, restart, restartWindow } from "./native.mjs";
import { launchProvider, recoverDestroy, runHarness } from "./run.mjs";
import { sweep } from "./sweep.mjs";

const scope = {
  account: "123456789012", region: "us-east-1", profile: "sandbox-deploy", fixtureProfile: "sandbox-fixture",
  vpc: "vpc-0123456789abcdef0", subnets: ["subnet-0123456789abcdef1", "subnet-0123456789abcdef2"],
  hostname: "eve.example.test", certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-4444-8888-555555555555",
};
const uuid = "abb34f12-aaaa-4aaa-aaaa-0123456789ab";
const tags = harnessTags(uuid, "2000-01-01T00:00:00.000Z");
const fixturePassword = "synthetic.fixture%password.28";
const server = "sg-0123456789abcdef1";
const client = "sg-0123456789abcdef2";
const writes = new Set(["createStack", "deleteStack", "createLogGroup", "deleteLogGroup", "deleteFileSystem", "stopTask", "batchDeleteImage"]);
const skip = Symbol("default fake behavior");
const entries = (map) => [...map.values()].map((item) => globalThis.structuredClone(item));
const stackArn = (name) => `arn:aws:cloudformation:${scope.region}:${scope.account}:stack/${name}/${uuid}`;
const groupArn = (name) => `arn:aws:logs:${scope.region}:${scope.account}:log-group:${name}`;
const ecsArn = (path) => `arn:aws:ecs:${scope.region}:${scope.account}:${path}`;
const elbArn = (path) => `arn:aws:elasticloadbalancing:${scope.region}:${scope.account}:${path}`;
const dbArn = (name) => `arn:aws:rds:${scope.region}:${scope.account}:db:${name}`;
const secretArn = `arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:rds!db-synthetic-abc123`;
const fault = (name, status, message) => Object.assign(new Error(message ?? "stub fault"), {
  name, $metadata: { httpStatusCode: status },
});
// PREFLIGHT_READERS exercises every absence reader with resources that cannot exist; each kind answers as AWS does.
const readerProbes = {
  describeSecurityGroups: ["InvalidGroup.NotFound", 400], describeSecurityGroupRules: ["InvalidSecurityGroupRuleId.NotFound", 400],
  describeRepositories: ["RepositoryNotFoundException", 400], describeAccessPoints: ["AccessPointNotFound", 404],
  describeMountTargets: ["MountTargetNotFound", 404], describeLoadBalancers: ["LoadBalancerNotFound", 400],
  describeTargetGroups: ["TargetGroupNotFound", 400], describeListeners: ["ListenerNotFound", 400], describeRules: ["RuleNotFound", 400],
  getRole: ["NoSuchEntity", 404], getRolePolicy: ["NoSuchEntityException", 404], describeSecret: ["ResourceNotFoundException", 400],
  describeFileSystems: ["FileSystemNotFound", 404], describeServices: ["ClusterNotFoundException", 400],
  listTagsForResource: ["ResourceNotFoundException", 400], filterLogEvents: ["ResourceNotFoundException", 400],
  describeDBInstances: ["DBInstanceNotFoundFault", 404], describeTargetHealth: ["TargetGroupNotFound", 400],
  describeTaskDefinition: ["ClientException", 400], getSecretValue: ["ResourceNotFoundException", 400],
};
const readerProbe = (operation, input) => ["eden-live-absent-reader", "fedcba9876543210", "sg-00703b38a4671f7a7"].some((mark) =>
  JSON.stringify(input).includes(mark))
    ? readerProbes[operation] ?? (["describeClusters", "listTaskDefinitions", "describeLogGroups"].includes(operation) ? "empty" : undefined)
    : undefined;
const stackMember = (LogicalResourceId, ResourceType, PhysicalResourceId) => ({
  LogicalResourceId, ResourceType, PhysicalResourceId, ResourceStatus: "CREATE_COMPLETE",
});

// An Eden stack left by an ambiguous deploy: its service still runs, its task is registered behind the load balancer, and its
// repository still holds its images, so, as in AWS, CloudFormation's first delete ends DELETE_FAILED on the repository.
const edenImages = ["a", "b"].map((c) => "sha256:" + c.repeat(64));
const edenAlb = elbArn("loadbalancer/app/eden-preview-live/0123456789abcdef");
const edenListener = elbArn("listener/app/eden-preview-live/0123456789abcdef/fedcba9876543211");
const edenTargets = elbArn("targetgroup/eden-preview-live/0123456789abcdee");
function edenRepository(runTags, { registered = "10.0.1.9", failedMember = "Repository", skippedMember } = {}) {
  const images = new Set(edenImages);
  const deletes = new Set();
  return ({ operation, input, state }) => {
    if (operation === "describeListeners") return { Listeners: [{ LoadBalancerArn: edenAlb, ListenerArn: edenListener }] };
    if (operation === "describeTargetGroups") return { TargetGroups: [{ TargetGroupArn: edenTargets }] };
    if (operation === "describeRules") {
      return { Rules: [{ IsDefault: true, RuleArn: edenListener.replace(":listener/", ":listener-rule/") + "/0000000000000001" }] };
    }
    if (operation === "describeTargetHealth") {
      return { TargetHealthDescriptions: [{ Target: { Id: registered, Port: 8080 }, TargetHealth: { State: "healthy" } }] };
    }
    if (operation === "describeServices") {
      return { failures: [], services: [{ serviceArn: input.services[0], clusterArn: input.cluster,
        loadBalancers: [{ targetGroupArn: edenTargets, containerName: "eve", containerPort: 8080 }] }] };
    }
    const task = (cluster) => cluster.replace(":cluster/", ":task/") + "/0123456789abcdef0123456789abcdef";
    if (operation === "listTasks") return { taskArns: [task(input.cluster)] };
    if (operation === "describeTasks") {
      return { failures: [], tasks: [{ taskArn: task(input.cluster), clusterArn: input.cluster, group: "service:" + input.cluster.split("/").at(-1),
        attachments: [{ type: "ElasticNetworkInterface", details: [{ name: "privateIPv4Address", value: "10.0.1.9" }] }] }] };
    }
    if (operation === "listTagsForResource" && input.resourceArn.includes(":repository/")) {
      return { tags: Object.entries(runTags).map(([Key, Value]) => ({ Key, Value })) };
    }
    if (operation === "describeImages") return { imageDetails: [...images].map((imageDigest) => ({ imageDigest })) };
    if (operation === "batchDeleteImage") {
      for (const { imageDigest } of input.imageIds) images.delete(imageDigest);
      return { imageIds: input.imageIds, failures: [] };
    }
    // CloudFormation cannot delete a nonempty repository: the stack ends DELETE_FAILED on it, everything else deleted.
    const stack = operation === "deleteStack" ? state.stacks.get(input.StackName) : undefined;
    if (stack?.members.some(({ ResourceType }) => ResourceType === "AWS::ECR::Repository") && !deletes.has(input.StackName) &&
        (images.size > 0 || failedMember !== "Repository")) {
      deletes.add(input.StackName);
      stack.StackStatus = "DELETE_FAILED";
      stack.token = input.ClientRequestToken;
      stack.members = stack.members.map((member) => ({ ...member, ResourceStatus: member.LogicalResourceId === failedMember ? "DELETE_FAILED"
        : member.LogicalResourceId === skippedMember || ["AWS::EFS::FileSystem", "AWS::Logs::LogGroup"].includes(member.ResourceType)
          ? "DELETE_SKIPPED" : "DELETE_COMPLETE" }));
      return {};
    }
    return skip;
  };
}
function addEdenStack(sim, runTags, name = "eden-preview-live") {
  const file = sim.addFile("fs-0123456789abcdef9", runTags);
  sim.addGroup("/eden/" + name, runTags, [{ timestamp: 1770000000000, message: "eve started", logStreamName: "eve/1" }]);
  return sim.addStack(name, runTags, [
    stackMember("Repository", "AWS::ECR::Repository", name),
    stackMember("Cluster", "AWS::ECS::Cluster", name),
    stackMember("Service", "AWS::ECS::Service", ecsArn(`service/${name}/${name}`)),
    stackMember("FileSystem", "AWS::EFS::FileSystem", file),
    stackMember("LogGroup", "AWS::Logs::LogGroup", "/eden/" + name),
    stackMember("LoadBalancer", "AWS::ElasticLoadBalancingV2::LoadBalancer", edenAlb),
    stackMember("Listener", "AWS::ElasticLoadBalancingV2::Listener", edenListener),
    stackMember("TargetGroup", "AWS::ElasticLoadBalancingV2::TargetGroup", edenTargets),
  ]);
}

function assertRefusal(result, reason, operation) {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "AWS_SWEEP_" + reason);
  assert.ok(result.error.message && result.error.remediation);
  assert.equal(result.error.operation, operation);
}

function simulation({
  account = scope.account, region = scope.region, intercept = () => skip,
} = {}) {
  const stacks = new Map(), files = new Map(), groups = new Map(), databases = new Map(), removed = new Map();
  const calls = [], sent = [];
  const tagList = (values) => Object.entries(values).map(([Key, Value]) => ({ Key, Value }));
  function addStack(name, values = tags, members = []) {
    const id = stackArn(name);
    stacks.set(id, {
      StackId: id, StackName: name, StackStatus: "CREATE_COMPLETE", CreationTime: new Date("2026-01-01T00:00:00.000Z"),
      Tags: tagList(values), members,
    });
    return id;
  }
  function addGroup(name, values = tags, events = []) {
    const arn = groupArn(name);
    groups.set(arn, { logGroupName: name, arn: arn + ":*", logGroupArn: arn, creationTime: 1770000000000, tags: { ...values }, events });
    return arn;
  }
  function addFile(id, values = tags) {
    files.set(id, {
      FileSystemId: id, OwnerId: scope.account, CreationTime: new Date("2026-01-01T00:00:00.000Z"),
      FileSystemArn: `arn:aws:elasticfilesystem:${scope.region}:${scope.account}:file-system/${id}`,
      NumberOfMountTargets: 0, LifeCycleState: "available", Tags: tagList(values),
    });
    return id;
  }
  const state = { stacks, files, groups, databases, removed, calls, sent, addStack, addFile, addGroup };
  function aws(principal = "AROAFIXTURE") {
    return {
      region,
      async call(service, operation, input) {
        calls.push({ service, operation, input, principal });
        if (writes.has(operation)) sent.push({ operation, input });
        const probe = readerProbe(operation, input);
        if (probe) {
          if (probe === "empty") {
            return operation === "describeClusters" ? { clusters: [], failures: [{ arn: input.clusters[0], reason: "MISSING" }] }
              : operation === "listTaskDefinitions" ? { taskDefinitionArns: [] } : { logGroups: [] };
          }
          throw fault(probe[0], probe[1]);
        }
        const override = await intercept({ service, operation, input, state });
        if (override !== skip) return override;
        if (operation === "getCallerIdentity") return {
          Account: account, Arn: `arn:aws:sts::${account}:assumed-role/${principal}/test`, UserId: principal + ":test",
        };
        switch (operation) {
        case "getAuthorizationToken":
          return { authorizationData: [{ authorizationToken: Buffer.from("AWS:token").toString("base64"), proxyEndpoint: "https://token.dkr.ecr.example" }] };
        case "listStacks":
          return { StackSummaries: entries(stacks) };
        case "describeStacks": {
          const stack = stacks.get(input.StackName) ?? removed.get(input.StackName);
          if (!stack) throw fault("ValidationError", 400, `Stack with id ${input.StackName} does not exist`);
          return { Stacks: [globalThis.structuredClone(stack)] };
        }
        case "listStackResources":
          return { StackResourceSummaries: globalThis.structuredClone((stacks.get(input.StackName) ?? removed.get(input.StackName)).members) };
        case "describeStackEvents": {
          const stack = stacks.get(input.StackName) ?? removed.get(input.StackName);
          return { StackEvents: [{
            StackId: stack.StackId, PhysicalResourceId: stack.StackId, LogicalResourceId: stack.StackName,
            ResourceType: "AWS::CloudFormation::Stack", ClientRequestToken: stack.token,
            ResourceStatus: stack.StackStatus === "DELETE_COMPLETE" ? "DELETE_COMPLETE" : "CREATE_IN_PROGRESS",
          }] };
        }
        case "createStack": {
          const { StackName: name, TemplateBody, Parameters } = input;
          const template = JSON.parse(TemplateBody);
          const { Database, ClientSecurityGroup, DatabaseIngress } = template.Resources;
          assert.equal(Database.DeletionPolicy, "Delete");
          assert.equal(Database.UpdateReplacePolicy, "Delete");
          assert.equal(Database.Properties.MultiAZ, false);
          assert.equal(Database.Properties.PubliclyAccessible, false);
          assert.equal(Database.Properties.BackupRetentionPeriod, 0);
          assert.equal(Database.Properties.DeleteAutomatedBackups, true);
          assert.equal(Database.Properties.ManageMasterUserPassword, true);
          assert.equal(Database.Properties.EngineVersion, "16");
          assert.equal(ClientSecurityGroup.Properties.SecurityGroupIngress, undefined);
          assert.deepEqual(DatabaseIngress.Properties.SourceSecurityGroupId, { Ref: "ClientSecurityGroup" });
          assert.equal(template.Resources.DatabaseParameters.Properties.Parameters["rds.force_ssl"], "1");
          assert.equal(Parameters.find(({ ParameterKey }) => ParameterKey === "DatabaseId").ParameterValue, name);
          assert(!TemplateBody.includes(fixturePassword));
          const id = addStack(name, Object.fromEntries(input.Tags.map(({ Key, Value }) => [Key, Value])), [
            ["Database", "AWS::RDS::DBInstance", name],
            ["DatabaseSecurityGroup", "AWS::EC2::SecurityGroup", server],
            ["ClientSecurityGroup", "AWS::EC2::SecurityGroup", client],
          ].map(([LogicalResourceId, ResourceType, PhysicalResourceId]) => ({
            LogicalResourceId, ResourceType, PhysicalResourceId, ResourceStatus: "CREATE_COMPLETE",
          })));
          const stack = stacks.get(id);
          stack.token = input.ClientRequestToken;
          stack.Outputs = [
            { OutputKey: "DatabaseId", OutputValue: name },
            { OutputKey: "DatabaseSecurityGroupId", OutputValue: server },
            { OutputKey: "ClientSecurityGroupId", OutputValue: client },
          ];
          databases.set(name, {
            DBInstanceIdentifier: name, DBInstanceArn: dbArn(name), DbiResourceId: "db-SYNTHETIC", DBInstanceStatus: "available",
            Engine: "postgres", EngineVersion: "16.10", DBInstanceClass: "db.t4g.micro", AllocatedStorage: 20,
            DBName: "eden", MasterUsername: "eden_fixture", MultiAZ: false, PubliclyAccessible: false,
            BackupRetentionPeriod: 0, StorageEncrypted: true,
            DBSubnetGroup: { VpcId: scope.vpc, Subnets: scope.subnets.map((SubnetIdentifier) => ({ SubnetIdentifier })) },
            VpcSecurityGroups: [{ VpcSecurityGroupId: server }], CACertificateIdentifier: "rds-ca-rsa2048-g1",
            Endpoint: { Address: "fixture.zz.us-east-1.rds.amazonaws.com", Port: 5432 }, MasterUserSecret: { SecretArn: secretArn },
          });
          const result = await intercept({ service, operation: "fixtureCreateCommitted", input, state });
          if (result !== skip) return result;
          return { StackId: id };
        }
        case "deleteStack": {
          const live = stacks.get(input.StackName);
          assert(live && input.ClientRequestToken && !input.RetainResources && !input.DeletionMode);
          stacks.delete(input.StackName);
          databases.delete(live.StackName);
          removed.set(input.StackName, {
            ...live, StackStatus: "DELETE_COMPLETE", token: input.ClientRequestToken,
            members: live.members.map((member) => ({
              ...member, ResourceStatus: ["AWS::EFS::FileSystem", "AWS::Logs::LogGroup"].includes(member.ResourceType)
                ? "DELETE_SKIPPED" : "DELETE_COMPLETE",
            })),
          });
          return {};
        }
        case "describeDBInstances":
          if (!databases.has(input.DBInstanceIdentifier)) throw fault("DBInstanceNotFoundFault", 404);
          return { DBInstances: [globalThis.structuredClone(databases.get(input.DBInstanceIdentifier))] };
        case "describeDBSnapshots":
          return { DBSnapshots: [] };
        case "describeDBInstanceAutomatedBackups":
          return { DBInstanceAutomatedBackups: [] };
        case "describeSecurityGroups":
          return { SecurityGroups: [
            { OwnerId: scope.account, VpcId: scope.vpc, GroupId: client, IpPermissions: [] },
            { OwnerId: scope.account, VpcId: scope.vpc, GroupId: server, IpPermissions: [{
              IpProtocol: "tcp", FromPort: 5432, ToPort: 5432, UserIdGroupPairs: [{ GroupId: client }],
            }] },
          ] };
        case "getSecretValue":
          assert.equal(principal, "AROAFIXTURE");
          assert.equal(input.SecretId, secretArn);
          return { ARN: secretArn, SecretString: JSON.stringify({ username: "eden_fixture", password: fixturePassword }) };
        case "describeSecret":
          assert.equal(input.SecretId, secretArn);
          if (!databases.size) throw fault("ResourceNotFoundException", 400);
          return { ARN: secretArn };
        case "describeFileSystems":
          if (input.FileSystemId) {
            const file = files.get(input.FileSystemId);
            if (!file) throw fault("FileSystemNotFound", 404);
            return { FileSystems: [globalThis.structuredClone(file)] };
          }
          return { FileSystems: entries(files) };
        case "describeMountTargets":
          return { MountTargets: [] };
        case "describeAccessPoints":
          return { AccessPoints: [] };
        case "describeReplicationConfigurations":
          return { Replications: [] };
        case "deleteFileSystem":
          assert.equal(files.delete(input.FileSystemId), true);
          return {};
        case "describeLogGroups":
          assert.equal(input.logGroupNamePrefix, undefined);
          if (input.logGroupIdentifiers) {
            assert(input.logGroupIdentifiers.every((name) => !name.startsWith("arn:")), "Same-account AWS accepts names only.");
          }
          return { logGroups: input.logGroupIdentifiers ? entries(groups).filter((item) => input.logGroupIdentifiers.includes(item.logGroupName)) : entries(groups) };
        case "listTagsForResource":
          assert(groups.has(input.resourceArn));
          return { tags: globalThis.structuredClone(groups.get(input.resourceArn).tags) };
        case "describeSubscriptionFilters":
          return { subscriptionFilters: [] };
        case "describeMetricFilters":
          return { metricFilters: [] };
        case "createLogGroup":
          assert(!groups.has(groupArn(input.logGroupName)));
          addGroup(input.logGroupName, input.tags);
          return {};
        case "filterLogEvents": {
          const group = [...groups.values()].find((item) => item.logGroupName === input.logGroupIdentifier || item.logGroupArn === input.logGroupIdentifier);
          assert(group, "The events are read while the group still exists.");
          return { events: globalThis.structuredClone(group.events) };
        }
        case "deleteLogGroup":
          assert.equal(groups.delete(groupArn(input.logGroupName)), true);
          return {};
        default:
          throw new Error("Unexpected simulated SDK command.");
        }
      },
    };
  }
  return { ...state, aws };
}

test("sweep defaults to a complete read and does not write", async () => {
  const sim = simulation();
  const stack = sim.addStack("any-disposable-stack");
  const fs = sim.addFile("fs-0123456789abcdef0");
  const log = sim.addGroup("/unrelated-looking/expired");
  const current = sim.addGroup("/unrelated-looking/current", { ...tags, [expiryKey]: "2999-01-01T00:00:00.000Z" });
  sim.addGroup("/eden/manager-only", { [managerKey]: managerValue });
  sim.addGroup("/eden/expiry-only", { [expiryKey]: tags[expiryKey] });
  sim.addGroup("/eden/missing-run", { [managerKey]: managerValue, [expiryKey]: tags[expiryKey] });
  const output = await sweep(sim.aws(), scope);
  assert.equal(output.ok, true);
  assert.equal(output.mode, "dry-run");
  assert.equal(output.inventoryComplete, true);
  assert.deepEqual(new Set(output.remaining.map(({ id }) => id)), new Set([stack, fs, log, current]));
  assert.equal(output.remaining.find(({ id }) => id === current).reason, "unexpired");
  assert.deepEqual(output.removed, []);
  assert.deepEqual(sim.sent, []);
});

test("apply sweeps expired stacks and their retained native objects but leaves live or look-alike groups", async () => {
  const sim = simulation();
  const file = sim.addFile("fs-0123456789abcdef0");
  const group = sim.addGroup("/arbitrary/retained");
  const stack = sim.addStack("some-fixture", tags, [
    { LogicalResourceId: "Filesystem", ResourceType: "AWS::EFS::FileSystem", PhysicalResourceId: file, ResourceStatus: "CREATE_COMPLETE" },
    { LogicalResourceId: "Logs", ResourceType: "AWS::Logs::LogGroup", PhysicalResourceId: "/arbitrary/retained", ResourceStatus: "CREATE_COMPLETE" },
  ]);
  const live = sim.addGroup("/eden/unexpired", { ...tags, [expiryKey]: "2999-01-01T00:00:00.000Z" });
  const manager = sim.addGroup("/eden/manager-only", { [managerKey]: managerValue });
  const expiry = sim.addGroup("/eden/expiry-only", { [expiryKey]: tags[expiryKey] });
  const run = sim.addGroup("/eden/run-only", { [runKey]: uuid });
  const output = await sweep(sim.aws(), scope, { apply: true });
  assert.equal(output.ok, true);
  assert.deepEqual(output.removed, [{ kind: "stack", id: stack }, { kind: "efs", id: file }, { kind: "logs", id: group }]);
  assert.deepEqual(output.remaining, [{ kind: "logs", id: live, reason: "unexpired" }]);
  assert.deepEqual([...sim.groups.keys()], [live, manager, expiry, run]);
  assert.equal(sim.stacks.size + sim.files.size, 0);
});

test("apply does not select a resource with a parseable but non-canonical expiry", async () => {
  const sim = simulation();
  const id = sim.addGroup("/eden/non-canonical-expiry", { ...tags, [expiryKey]: "2000-01-01T00:00:00Z" });
  const output = await sweep(sim.aws(), scope, { apply: true });
  assert.equal(output.ok, true);
  assert.equal(output.inventoryComplete, true);
  assert.deepEqual(output.remaining, []);
  assert.deepEqual(output.removed, []);
  assert.deepEqual(sim.sent, []);
  assert(sim.groups.has(id));
});

for (const bad of [{ account: "987654321098" }, { region: "us-west-2" }]) {
  test(`apply refuses the wrong ${Object.keys(bad)[0]} before inventory or writes`, async () => {
    const sim = simulation(bad);
    sim.addStack("preview-fixture");
    const output = await sweep(sim.aws(), scope, { apply: true });
    assertRefusal(output, bad.account ? "ACCOUNT_MISMATCH" : "REGION_MISMATCH");
    assert.deepEqual(sim.sent, []);
    assert(sim.calls.every(({ operation }) => operation === "getCallerIdentity"));
  });
}

test("apply does not treat a missing second page as empty", async () => {
  const sim = simulation({
    intercept({ operation, input, state }) {
      if (operation !== "listStacks") return skip;
      return input.NextToken ? { NextToken: undefined } : { StackSummaries: entries(state.stacks), NextToken: "second" };
    },
  });
  sim.addStack("expired-stack");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "PAGE_ITEMS_MISSING", "cfn.listStacks");
  assert.equal(output.inventoryComplete, false);
  assert.deepEqual(sim.sent, []);
});

test("apply follows a continuation rather than using only the first page", async () => {
  const sim = simulation({
    intercept({ operation, input, state }) {
      if (operation !== "listStacks") return skip;
      const list = entries(state.stacks);
      if (input.NextToken === "next") return { StackSummaries: list.slice(1) };
      return list.length === 2 ? { StackSummaries: list.slice(0, 1), NextToken: "next" } : { StackSummaries: list };
    },
  });
  const first = sim.addStack("first");
  const second = sim.addStack("second");
  const result = await sweep(sim.aws(), scope, { apply: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.removed.map(({ id }) => id), [first, second]);
});

test("apply does not treat AccessDenied as untagged or absent", async () => {
  const sim = simulation({
    intercept({ operation }) {
      if (operation === "listTagsForResource") throw fault("AccessDeniedException", 403);
      return skip;
    },
  });
  sim.addStack("expired-stack");
  sim.addGroup("/eden/expired");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "ACCESS_DENIED", "logs.listTagsForResource");
  assert.equal(output.inventoryComplete, false);
  assert.deepEqual(sim.sent, []);
});

for (const [reason, name, status, message] of [
  ["THROTTLED", "ThrottlingException", 400, /AWS throttled/u],
  ["NOT_FOUND_UNPROVEN", "NotFoundException", 404, /does not prove absence/u],
  ["REQUEST_FAILED", "InternalServerError", 500, /read failed/u],
]) {
  test(`apply reports ${reason} without raw SDK text or losing prior progress`, async () => {
    const file = "fs-0123456789abcdef0";
    const privateText = "synthetic-private-sdk-message";
    const sim = simulation({
      intercept({ operation, input }) {
        if (operation === "describeMountTargets" && input.FileSystemId === file) throw fault(name, status, privateText);
        return skip;
      },
    });
    const deleted = sim.addStack("empty-expired-stack");
    sim.addFile(file);
    const later = sim.addGroup("/eden/not-yet-inspected");
    const output = await sweep(sim.aws(), scope, { apply: true });
    assertRefusal(output, reason, "efs.describeMountTargets");
    assert.match(output.error.message, message);
    assert(!JSON.stringify(output).includes(privateText));
    assert.equal(output.inventoryComplete, true);
    assert.deepEqual(output.removed, [{ kind: "stack", id: deleted }]);
    assert.deepEqual(output.remaining, [{ kind: "efs", id: file, reason: "AWS_SWEEP_" + reason },
      { kind: "logs", id: later, reason: "expired" }]);
    assert.deepEqual(sim.sent.map(({ operation }) => operation), ["deleteStack"]);
    assert.equal(sim.sent[0].input.StackName, deleted);
    assert(sim.files.has(file) && sim.groups.has(later));
  });
}

for (const [reason, fields, members, message] of [
  ["STACK_NOT_SETTLED", { StackStatus: "UPDATE_IN_PROGRESS" }, [], /still changing/u],
  ["STACK_KIND_UNKNOWN", {}, [stackMember("Bucket", "AWS::S3::Bucket", "other-owner")], /does not manage/u],
  ["STACK_TERMINATION_PROTECTED", { EnableTerminationProtection: true }, [], /termination protection/u],
  ["STACK_NESTED", { ParentId: stackArn("other-owner"), RootId: stackArn("other-owner") }, [], /nested stack/u],
]) {
  test(`apply refuses ${reason} before any delete`, async () => {
    const sim = simulation();
    const id = sim.addStack("expired-stack", tags, members);
    Object.assign(sim.stacks.get(id), fields);
    const output = await sweep(sim.aws(), scope, { apply: true });
    assertRefusal(output, reason);
    assert.match(output.error.message, message);
    assert.equal(output.inventoryComplete, true);
    assert.deepEqual(output.remaining, [{ kind: "stack", id, reason: "AWS_SWEEP_" + reason }]);
    assert.deepEqual(output.removed, []);
    assert.deepEqual(sim.sent, []);
    assert(sim.stacks.has(id));
  });
}

test("apply refuses a stack whose tags changed after inventory, even to another expired timestamp", async () => {
  const sim = simulation({
    intercept({ operation, input, state }) {
      if (operation === "listStackResources") {
        const changed = state.stacks.get(input.StackName).Tags.find((tag) => tag.Key === expiryKey);
        changed.Value = "2001-01-01T00:00:00.000Z";
      }
      return skip;
    },
  });
  const id = sim.addStack("usually-expired");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "STACK_CHANGED");
  assert.deepEqual(output.remaining, [{ kind: "stack", id, reason: "AWS_SWEEP_STACK_CHANGED" }]);
  assert.deepEqual(sim.sent, []);
});

test("apply rereads exact native EFS tags and rejects drift", async () => {
  const sim = simulation({
    intercept({ operation, input, state }) {
      if (operation === "describeFileSystems" && input.FileSystemId) {
        state.files.get(input.FileSystemId).Tags = [];
      }
      return skip;
    },
  });
  sim.addFile("fs-0123456789abcdef0");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "NATIVE_CHANGED");
  assert.deepEqual(sim.sent, []);
});

test("apply refuses to delete a same-name log group with a different birth", async () => {
  const sim = simulation({
    intercept({ operation, input, state }) {
      if (operation === "describeLogGroups" && input.logGroupIdentifiers) {
        state.groups.get(groupArn(input.logGroupIdentifiers[0])).creationTime += 1000;
      }
      return skip;
    },
  });
  sim.addGroup("/eden/reused-name");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "NATIVE_CHANGED");
  assert.deepEqual(sim.sent, []);
});

test("apply leaves EFS with an unknown mount target", async () => {
  const sim = simulation({
    intercept({ operation }) {
      if (operation === "describeMountTargets") return { MountTargets: [{ MountTargetId: "fsmt-0123456789abcdef0" }] };
      return skip;
    },
  });
  sim.addFile("fs-0123456789abcdef0");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "EFS_MOUNT_UNPROVEN");
  assert.deepEqual(sim.sent, []);
});

for (const [reason, method, page, message] of [
  ["EFS_ACCESS_POINT_UNPROVEN", "describeAccessPoints", {
    AccessPoints: [{ FileSystemId: "fs-0123456789abcdef0", AccessPointId: "fsap-11111111111111111" }],
  }, /access point outside/u],
  ["EFS_REPLICATION_PRESENT", "describeReplicationConfigurations", {
    Replications: [{ SourceFileSystemId: "fs-0123456789abcdef0" }],
  }, /replication configuration/u],
  ["LOG_SUBSCRIPTION_PRESENT", "describeSubscriptionFilters", { subscriptionFilters: [{ filterName: "subscription" }] }, /subscription filter/u],
  ["LOG_METRIC_FILTER_PRESENT", "describeMetricFilters", { metricFilters: [{ filterName: "metric" }] }, /metric filter/u],
]) {
  test(`apply leaves the exact native resource intact for ${reason}`, async () => {
    const sim = simulation({ intercept: ({ operation }) => operation === method ? page : skip });
    const kind = reason.startsWith("EFS") ? "efs" : "logs";
    const id = kind === "efs" ? sim.addFile("fs-0123456789abcdef0") : sim.addGroup("/eden/has-a-filter");
    const output = await sweep(sim.aws(), scope, { apply: true });
    assertRefusal(output, reason);
    assert.match(output.error.message, message);
    assert.equal(output.inventoryComplete, true);
    assert.deepEqual(output.remaining, [{ kind, id, reason: "AWS_SWEEP_" + reason }]);
    assert.deepEqual(output.removed, []);
    assert.deepEqual(sim.sent, []);
    assert((kind === "efs" ? sim.files : sim.groups).has(id));
  });
}

test("apply does not hide a partial-tag resource from the current-run census", async () => {
  const sim = simulation();
  const id = sim.addGroup("/eden/current-missing-manager", { [runKey]: uuid, [expiryKey]: tags[expiryKey] });
  const output = await sweep(sim.aws(), scope, { apply: true, runId: uuid });
  assert.equal(output.ok, true);
  assert.deepEqual(output.runResources, [{ kind: "logs", id }]);
  assert.deepEqual(output.remaining, []);
  assert.deepEqual(sim.sent, []);
});

test("an ambiguous provider's Eden stack is deleted by its proved run tags, its images only once the repository is all that is left, never the fixture or another run's", async (t) => {
  const runTags = harnessTags(uuid, "2999-01-01T00:00:00.000Z");
  const sim = simulation({ intercept: edenRepository(runTags) });
  const fixture = sim.addStack("eden-aws-live-fixture", runTags);
  const other = sim.addStack("eden-other-run", { ...runTags, [runKey]: "abb34f12-aaaa-4aaa-aaaa-0123456789ac" });
  const eden = addEdenStack(sim, runTags);
  const { deleteRunStack } = await import("./sweep.mjs");
  const directory = await mkdtemp(join(tmpdir(), "eden-live-aws-run-stack-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const kept = [];
  const removed = await deleteRunStack(sim.aws(), sim.aws("AROADEPLOY"), scope,
    { runId: uuid, except: fixture, exportTo: directory, redact: (text) => text, exported: (path) => kept.push(path) });
  assert.deepEqual(removed, [{ kind: "stack", id: eden }, { kind: "efs", id: "fs-0123456789abcdef9" },
    { kind: "logs", id: groupArn("/eden/eden-preview-live") }]);
  // The first delete runs with the service running and its own task registered and ends DELETE_FAILED on the repository
  // alone; only then do the images go, and the stack is deleted again.
  assert.deepEqual(sim.sent.map(({ operation, input }) => [operation, input.StackName ?? input.repositoryName ?? input.FileSystemId ?? input.logGroupName]), [
    ["deleteStack", eden], ["batchDeleteImage", "eden-preview-live"], ["deleteStack", eden], ["deleteFileSystem", "fs-0123456789abcdef9"],
    ["deleteLogGroup", "/eden/eden-preview-live"],
  ]);
  assert.deepEqual(sim.sent[1].input.imageIds, edenImages.map((imageDigest) => ({ imageDigest })));
  // The deploy identity, which owns the stack and repository, sends their writes; the fixture identity makes the
  // attachment reads the deploy grants do not allow.
  const by = (names) => [...new Set(sim.calls.filter(({ operation }) => names.includes(operation)).map(({ principal }) => principal))];
  assert.deepEqual(by(["deleteStack", "batchDeleteImage"]), ["AROADEPLOY"]);
  assert.deepEqual(by(["describeReplicationConfigurations", "describeSubscriptionFilters", "describeMetricFilters", "describeTargetHealth"]),
    ["AROAFIXTURE"]);
  assert.equal(kept.length, 1);
  assert.deepEqual([...sim.stacks.keys()], [fixture, other]);

  // A repository that does not carry this run's tags keeps its images and its stack.
  const foreign = simulation({ intercept: edenRepository({ ...runTags, [runKey]: "abb34f12-aaaa-4aaa-aaaa-0123456789ac" }) });
  const kept2 = addEdenStack(foreign, runTags);
  await assert.rejects(deleteRunStack(foreign.aws(), foreign.aws("AROADEPLOY"), scope, { runId: uuid }), { message: "REPOSITORY_UNPROVEN" });
  assert.deepEqual(foreign.sent, []);
  assert(foreign.stacks.has(kept2));

  // A registration that is not one of the service's own tasks refuses before anything is deleted.
  const shared = simulation({ intercept: edenRepository(runTags, { registered: "10.0.9.9" }) });
  const sharedStack = addEdenStack(shared, runTags);
  await assert.rejects(deleteRunStack(shared.aws(), shared.aws("AROADEPLOY"), scope, { runId: uuid }), { message: "ALB_TARGET_FOREIGN" });
  assert.deepEqual(shared.sent, []);
  assert(shared.stacks.has(sharedStack));

  // A delete that fails on anything but the repository keeps the images and refuses.
  const stuck = simulation({ intercept: edenRepository(runTags, { failedMember: "Service" }) });
  const stuckStack = addEdenStack(stuck, runTags);
  await assert.rejects(deleteRunStack(stuck.aws(), stuck.aws("AROADEPLOY"), scope, { runId: uuid }), { message: "STACK_DELETE_FAILED" });
  assert.deepEqual(stuck.sent.map(({ operation }) => operation), ["deleteStack"]);
  assert(stuck.stacks.has(stuckStack));

  // A skipped member other than the file system and log group may still pull the images: they are kept, and it refuses.
  const skipped = simulation({ intercept: edenRepository(runTags, { skippedMember: "Service" }) });
  const skippedStack = addEdenStack(skipped, runTags);
  await assert.rejects(deleteRunStack(skipped.aws(), skipped.aws("AROADEPLOY"), scope, { runId: uuid }), { message: "STACK_DELETE_FAILED" });
  assert.deepEqual(skipped.sent.map(({ operation }) => operation), ["deleteStack"]);
  assert(skipped.stacks.has(skippedStack));

  // A stack that cannot be deleted yet keeps its images: nothing is deleted.
  const changing = simulation({ intercept: edenRepository(runTags) });
  const busy = addEdenStack(changing, runTags);
  changing.stacks.get(busy).StackStatus = "UPDATE_IN_PROGRESS";
  await assert.rejects(deleteRunStack(changing.aws(), changing.aws("AROADEPLOY"), scope, { runId: uuid }), { message: "STACK_NOT_SETTLED" });
  assert.deepEqual(changing.sent, []);
  assert(changing.stacks.has(busy));
});

test("end reconciliation never sweeps the current run even when it is expired", async () => {
  const sim = simulation();
  const keep = [
    sim.addStack("current-run-unproved"),
    sim.addFile("fs-0123456789abcdef0"),
    sim.addGroup("/eden/current-run-unproved"),
  ];
  const remove = sim.addGroup("/eden/other-expired-run", { ...tags, [runKey]: "abb34f12-aaaa-4aaa-aaaa-0123456789ac" });
  const output = await sweep(sim.aws(), scope, { apply: true, runId: uuid });
  assert.equal(output.ok, true);
  assert.deepEqual(output.remaining.map(({ id, reason }) => [id, reason]), keep.map((id) => [id, "current-run"]));
  assert.deepEqual(output.runResources.map(({ id }) => id), keep);
  assert.deepEqual(output.removed, [{ kind: "logs", id: remove }]);
  assert.deepEqual(sim.sent.map(({ operation }) => operation), ["deleteLogGroup"]);
});

test("sweep keeps the current run's log group whole and redacted before deleting it, and never exports another run's", async (t) => {
  const secret = 'synthetic."quoted\\secret".28';
  const group = groupArn("/unrelated-looking/current-run");
  const older = groupArn("/unrelated-looking/older-run");
  const events = [{ timestamp: 1770000000000, message: `eve listening with ${secret} and ` + fixturePassword, logStreamName: "eve/" + "1".repeat(32) }];
  let pages = 0;
  const sim = simulation({ intercept({ operation, input }) {
    if (operation !== "filterLogEvents") return skip;
    assert.deepEqual(input.logGroupIdentifier, group);
    return ++pages === 1 ? { events: [], nextToken: "page-2" } : { events };
  } });
  sim.addGroup("/unrelated-looking/older-run", { ...tags, [runKey]: "abb34f12-aaaa-4aaa-aaaa-0123456789ac" });
  sim.addGroup("/unrelated-looking/current-run", { ...tags, [runKey]: uuid }, events);
  const { deleteOrphan, readLogGroup } = await import("./sweep.mjs");
  const directory = await mkdtemp(join(tmpdir(), "eden-live-aws-sweep-export-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const redact = (text) => [secret, fixturePassword].reduce((out, needle) => out.split(needle).join("<redacted>"), text);
  const kept = [];
  const options = { exportTo: directory, redact, exported: (path) => kept.push(path), runId: uuid };
  // The standalone sweep never deletes the current run's group, and deletes an older run's without reading its events.
  const output = await sweep(sim.aws(), scope, { apply: true, ...options });
  assert.equal(output.ok, true, JSON.stringify(output.error));
  assert.deepEqual(output.removed, [{ kind: "logs", id: older }]);
  assert.deepEqual(kept, []);
  assert.equal(pages, 0);
  // The harness's own retention cleanup exports the current run's group, every page, with each text redacted before it is serialized.
  const receipt = { ...await readLogGroup(sim.aws(), scope, group), kind: "logs" };
  await deleteOrphan(sim.aws(), scope, receipt, options);
  assert.equal(pages, 2);
  assert.equal(kept.length, 1);
  assert.match(kept[0], /log-events-[^/]+-[0-9a-f]{16}\.json$/u);
  assert(kept[0].length < directory.length + 120);
  const text = await readFile(kept[0], "utf8");
  assert(!text.includes(secret) && !text.includes(JSON.stringify(secret).slice(1, -1)) && !text.includes(fixturePassword));
  const exported = JSON.parse(text);
  assert.equal(exported.logGroup, group);
  assert.deepEqual(exported.events, [{ ...events[0], message: "eve listening with <redacted> and <redacted>" }]);
  const order = sim.calls.filter(({ operation }) => operation === "filterLogEvents" || operation === "deleteLogGroup").map(({ operation }) => operation);
  assert.deepEqual(order, ["deleteLogGroup", "filterLogEvents", "filterLogEvents", "deleteLogGroup"]);
  assert.equal(sim.groups.size, 0);
});

test("sweep refuses to delete a log group that changed while its events were exported", async (t) => {
  const group = groupArn("/unrelated-looking/expired");
  const sim = simulation({ intercept({ operation, state }) {
    if (operation !== "filterLogEvents") return skip;
    state.groups.get(group).tags[runKey] = "abb34f12-aaaa-4aaa-aaaa-0123456789ac";
    return { events: [] };
  } });
  sim.addGroup("/unrelated-looking/expired", { ...tags, [runKey]: uuid });
  const directory = await mkdtemp(join(tmpdir(), "eden-live-aws-sweep-export-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { deleteOrphan, readLogGroup } = await import("./sweep.mjs");
  const receipt = { ...await readLogGroup(sim.aws(), scope, group), kind: "logs" };
  const kept = [];
  await assert.rejects(deleteOrphan(sim.aws(), scope, receipt, { exportTo: directory, runId: uuid, exported: (path) => kept.push(path) }), /NATIVE_CHANGED/u);
  assert.equal(kept.length, 1);
  assert(!sim.sent.some(({ operation }) => operation === "deleteLogGroup"));
  assert(sim.groups.has(group));
});

test("apply does not delete a stack whose member inventory is incomplete", async () => {
  const sim = simulation({
    intercept({ operation, input }) {
      if (operation !== "listStackResources") return skip;
      return input.NextToken ? {} : { StackResourceSummaries: [], NextToken: "more-members" };
    },
  });
  sim.addStack("incomplete-member-page");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "PAGE_ITEMS_MISSING", "cfn.listStackResources");
  assert.deepEqual(sim.sent, []);
});

test("apply refuses a stack with an ALB listener not in its membership", async () => {
  const lb = elbArn("loadbalancer/app/test/11111111");
  const sim = simulation({
    intercept({ operation }) {
      if (operation === "describeListeners") return { Listeners: [{ LoadBalancerArn: lb, ListenerArn: "foreign-listener" }] };
      if (operation === "describeTargetGroups") return { TargetGroups: [] };
      return skip;
    },
  });
  sim.addStack("has-a-foreign-listener", tags, [{
    LogicalResourceId: "Alb", ResourceType: "AWS::ElasticLoadBalancingV2::LoadBalancer",
    PhysicalResourceId: lb, ResourceStatus: "CREATE_COMPLETE",
  }]);
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "ALB_FOREIGN_LISTENER");
  assert.deepEqual(sim.sent, []);
});

for (const scenario of ["service has work", "target group still has a registration", "service and target group are drained"]) {
  test(`apply checks stack member drain: ${scenario}`, async () => {
    const cluster = ecsArn("cluster/disposable");
    const service = ecsArn("service/disposable/eve");
    const group = elbArn("targetgroup/disposable/0123456789abcdef");
    const inflight = Number(scenario === "service has work");
    const hasTarget = scenario === "target group still has a registration";
    const sim = simulation({
      intercept({ operation, input }) {
        if (operation === "describeServices") {
          assert.deepEqual(input, { cluster, services: [service] });
          const counts = { desiredCount: inflight, pendingCount: inflight, runningCount: 0 };
          return { failures: [], services: [{ clusterArn: cluster, serviceArn: service, ...counts, deployments: [counts] }] };
        }
        if (operation === "describeTargetHealth") {
          assert.deepEqual(input, { TargetGroupArn: group });
          return { TargetHealthDescriptions: hasTarget ? [{ Target: { Id: "192.0.2.10", Port: 8080 } }] : [] };
        }
        return skip;
      },
    });
    const id = sim.addStack("deployment", tags, [
      ["Cluster", "AWS::ECS::Cluster", "disposable"],
      ["Service", "AWS::ECS::Service", service],
      ["TargetGroup", "AWS::ElasticLoadBalancingV2::TargetGroup", group],
    ].map(([LogicalResourceId, ResourceType, PhysicalResourceId]) => ({
      LogicalResourceId, ResourceType, PhysicalResourceId, ResourceStatus: "CREATE_COMPLETE",
    })));
    const output = await sweep(sim.aws(), scope, { apply: true });
    if (inflight || hasTarget) {
      const reason = inflight ? "ECS_SERVICE_NOT_DRAINED" : "ALB_TARGET_REGISTERED";
      assertRefusal(output, reason);
      assert.equal(output.remaining[0].reason, "AWS_SWEEP_" + reason);
      assert.deepEqual(sim.sent, []);
    } else {
      assert.equal(output.ok, true);
      assert.deepEqual(output.removed, [{ kind: "stack", id }]);
      assert.deepEqual(sim.sent.map(({ operation }) => operation), ["deleteStack"]);
    }
  });
}

// The target group and definition the restart window is derived from: a 300 s deregistration delay, 30 s health checks
// with 2 healthy and 5 s timeout, a 60 s stop timeout.
const windowReads = (operation) => {
  if (operation === "describeTargetGroupAttributes") return { Attributes: [{ Key: "deregistration_delay.timeout_seconds", Value: "300" }] };
  if (operation === "describeTargetGroups") return { TargetGroups: [{
    TargetGroupArn: "disposable-tg", HealthCheckIntervalSeconds: 30, HealthyThresholdCount: 2, HealthCheckTimeoutSeconds: 5,
  }] };
  if (operation === "describeTaskDefinition") return { taskDefinition: { taskDefinitionArn: "definition", containerDefinitions: [{ name: "eve", stopTimeout: 60 }] } };
  return skip;
};

for (const scenario of ["exact listed replacement", "unrequested task miss", "duplicate ECS tag", "foreign ECS tag"]) {
  test(`restart checks exact task identity: ${scenario}`, async () => {
    const cluster = ecsArn("cluster/disposable");
    const service = ecsArn("service/disposable/eve");
    const definition = ecsArn("task-definition/disposable:1");
    const old = ecsArn("task/disposable/" + "1".repeat(32));
    const replacement = ecsArn("task/disposable/" + "2".repeat(32));
    const imageDigest = "sha256:" + "0".repeat(64);
    const out = { ClusterArn: cluster, ServiceArn: service, TargetGroupArn: "disposable-tg", OperationNonce: "unchanged" };
    let stopped = false;
    let seenMissing = false;
    const taskTags = Object.entries(tags).map(([key, value]) => ({ key, value }));
    if (scenario === "duplicate ECS tag") taskTags.push({ key: runKey, value: uuid });
    if (scenario === "foreign ECS tag") taskTags.find(({ key }) => key === runKey).value = "another-run";
    const sim = simulation({
      intercept({ operation, input }) {
        if (operation === "describeServices") {
          return { failures: [], services: [{
            serviceArn: service, serviceName: "eve", clusterArn: cluster, taskDefinition: definition,
            status: "ACTIVE", desiredCount: 1, runningCount: 1, pendingCount: 0, deployments: [{ status: "PRIMARY", rolloutState: "COMPLETED" }],
          }] };
        }
        if (operation === "listTasks") return { taskArns: input.desiredStatus === "RUNNING" ? [stopped ? replacement : old] : stopped ? [old] : [] };
        if (operation === "describeTasks") {
          const miss = stopped && !seenMissing;
          if (miss) seenMissing = true;
          return { tasks: input.tasks.filter((id) => !miss || id !== replacement).map((taskArn) => {
            const isStopped = stopped && taskArn === old;
            return {
              taskArn, clusterArn: cluster, lastStatus: isStopped ? "STOPPED" : "RUNNING", desiredStatus: isStopped ? "STOPPED" : "RUNNING",
              stopCode: isStopped ? "UserInitiated" : undefined, group: "service:eve", taskDefinitionArn: definition,
              tags: taskTags,
              containers: [{ name: "eve", imageDigest }], attachments: [{
                type: "ElasticNetworkInterface", details: [{ name: "privateIPv4Address", value: "192.0.2.10" }],
              }],
            };
          }), failures: miss ? [{
            arn: scenario === "unrequested task miss" ? ecsArn("task/disposable/" + "3".repeat(32)) : replacement, reason: "MISSING",
          }] : [] };
        }
        if (operation === "describeTargetHealth") return { TargetHealthDescriptions: [{
          Target: { Id: "192.0.2.10", Port: 8080 }, TargetHealth: { State: "healthy" },
        }] };
        if (operation === "describeTaskDefinition") {
          return { taskDefinition: { taskDefinitionArn: definition, containerDefinitions: [{ name: "eve", stopTimeout: 60 }] }, tags: [] };
        }
        if (operation === "stopTask") {
          assert.equal(input.cluster, cluster);
          assert.equal(input.task, old);
          stopped = true;
          return { task: { taskArn: old } };
        }
        return windowReads(operation);
      },
    });
    const id = sim.addStack("disposable");
    const row = sim.stacks.get(id);
    row.Outputs = [{ OutputKey: "OperationNonce", OutputValue: out.OperationNonce }];
    const result = restart(sim.aws(), scope, {
      stack: { id, birth: row.CreationTime.getTime(), state: row.StackStatus, tags }, out, expectedTags: tags,
      active: { taskArn: old }, d: { taskDefinitionArn: definition, imageDigest },
    });
    if (scenario === "exact listed replacement") {
      assert.equal((await result).taskArn, replacement);
      // The window is the stack's own stop path, read before the stop: 300 s drain + 60 s stop timeout + the 300 s boot
      // gate + 2 × 30 s + 5 s health checks + the margin, never a constant.
      const context = { out, d: { taskDefinitionArn: definition, imageDigest } };
      assert.deepEqual(await restartWindow(sim.aws(), scope, context), {
        deregistrationDelayMs: 300_000, stopTimeoutMs: 60_000, bootGateMs: 300_000, healthMs: 65_000, marginMs: 120_000, totalMs: 845_000,
      });
      const order = sim.calls.map(({ operation }) => operation);
      for (const read of ["describeTargetGroupAttributes", "describeTargetGroups", "describeTaskDefinition"]) {
        assert(order.indexOf(read) < order.indexOf("stopTask"), `${read} precedes the stop`);
      }
    } else await assert.rejects(result, { code: "ERR_ASSERTION" });
    const mayStop = !scenario.endsWith("ECS tag");
    assert.equal(seenMissing, mayStop);
    assert.deepEqual(sim.sent.map(({ operation }) => operation), mayStop ? ["stopTask"] : []);
  });
}

test("the readers dry pass exercises every absence reader under the identity that will call it, and names a denied one", async () => {
  const sim = simulation();
  const denied = () => Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
  // Like the live account: the fixture identity is refused IAM, the deploy identity is not.
  const fixture = { region: scope.region, call: (service, operation, input) =>
    service === "iam" ? Promise.reject(denied()) : sim.aws().call(service, operation, input) };
  const deploy = { region: scope.region, call: (service, operation, input) => sim.aws("AROADEPLOY").call(service, operation, input) };
  assert.equal((await proveReaders(fixture, deploy, scope)).length, 23);
  // The IAM reads reached the account through the deploy identity only: the fixture wrapper refuses them before recording.
  const iam = sim.calls.filter(({ service }) => service === "iam");
  assert.deepEqual(iam.map(({ operation, principal }) => [operation, principal]), [["getRole", "AROADEPLOY"], ["getRolePolicy", "AROADEPLOY"]]);
  // They name a role inside the deploy policy's role names, so the policy answers them as missing, not denied.
  for (const { input } of iam) assert.match(input.RoleName, /^eden-.*-task$/u);
  // The registry login is the fixture identity's, as the image pull's is; the deploy policy has no such grant.
  assert.deepEqual(sim.calls.filter(({ operation }) => operation === "getAuthorizationToken").map(({ principal }) => principal), ["AROAFIXTURE"]);
  const deployDenied = { region: scope.region, call: (service, operation, input) =>
    operation === "getCallerIdentity" ? sim.aws("AROADEPLOY").call(service, operation, input) : Promise.reject(denied()) };
  await assert.rejects(proveReaders(fixture, deployDenied, scope),
    /AWS::IAM::Role absence read under the deploy identity did not answer as missing: AccessDenied/u);
  const fixtureDenied = { region: scope.region, call: (service, operation, input) =>
    operation === "getCallerIdentity" ? sim.aws().call(service, operation, input) : Promise.reject(denied()) };
  await assert.rejects(proveReaders(fixtureDenied, deploy, scope),
    /AWS::EC2::SecurityGroup absence read under the fixture identity did not answer as missing: AccessDenied/u);
});

test("apply refuses a native object claimed by a live stack, even when the stack itself is not tagged", async () => {
  const sim = simulation();
  sim.addGroup("/eden/still-attached");
  sim.addStack("foreign-stack", {}, [
    { LogicalResourceId: "Logs", ResourceType: "AWS::Logs::LogGroup", PhysicalResourceId: "/eden/still-attached", ResourceStatus: "CREATE_COMPLETE" },
  ]);
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "NATIVE_STACK_MEMBER");
  assert.deepEqual(sim.sent, []);
});

test("apply does not infer absence after a failed post-delete read", async () => {
  const sim = simulation({
    intercept({ operation, input, state }) {
      if (operation === "describeFileSystems" && input.FileSystemId && !state.files.has(input.FileSystemId)) {
        throw fault("AccessDenied", 403);
      }
      return skip;
    },
  });
  const id = sim.addFile("fs-0123456789abcdef0");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "ACCESS_DENIED", "efs.describeFileSystems");
  assert.deepEqual(output.removed, []);
  assert.deepEqual(output.remaining, [{ kind: "efs", id, reason: "AWS_SWEEP_ACCESS_DENIED" }]);
  assert.deepEqual(sim.sent.map(({ operation }) => operation), ["deleteFileSystem"]);
});

test("apply refuses to count a different file system's not-found result as absence", async () => {
  const sim = simulation({
    intercept({ operation, input, state }) {
      if (operation === "describeFileSystems" && input.FileSystemId && !state.files.has(input.FileSystemId)) {
        throw fault("FileSystemNotFound", 404, "File system fs-11111111111111111 does not exist");
      }
      return skip;
    },
  });
  const id = sim.addFile("fs-0123456789abcdef0");
  const output = await sweep(sim.aws(), scope, { apply: true });
  assertRefusal(output, "NOT_FOUND_UNPROVEN", "efs.describeFileSystems");
  assert.deepEqual(output.removed, []);
  assert.deepEqual(output.remaining, [{ kind: "efs", id, reason: "AWS_SWEEP_NOT_FOUND_UNPROVEN" }]);
});

test("the standalone harness requires an explicit live switch", async () => {
  const runner = fileURLToPath(new URL("./run.mjs", import.meta.url));
  const command = promisify(execFile)(process.execPath, [runner, "--config", "never-read.json"]);
  await assert.rejects(command, (error) => error.code === 1 && JSON.parse(error.stdout).error.code === "AWS_LIVE_CONFIG" && !error.stderr);
});

test("recovery needs the live switch and a kept recovery directory, and answers one JSON refusal otherwise", async (t) => {
  const runner = fileURLToPath(new URL("./run.mjs", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "eden-aws-offline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const refused = (args) => promisify(execFile)(process.execPath, [runner, ...args]).then(() => assert.fail("recovery ran"), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout.trim().split("\n").length, 1);
    return JSON.parse(error.stdout).error;
  });
  assert.equal((await refused(["--recover", dir])).code, "AWS_LIVE_CONFIG");
  const missing = await refused(["--live", "--recover", dir]);
  assert.equal(missing.code, "AWS_LIVE_RECOVER");
  assert.match(missing.remediation, /--live --recover/u);
});

test("the standalone sweeper rejects duplicate scope keys before constructing clients", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eden-aws-offline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, "duplicate.json");
  await writeFile(config, '{"account":"000000000000","account":"123456789012","region":"us-east-1","profile":"offline"}');
  const entry = fileURLToPath(new URL("./sweep.mjs", import.meta.url));
  const run = promisify(execFile)(process.execPath, [entry, "--config", config, "--apply"], {
    env: { AWS_ENDPOINT_URL: "https://example.invalid" },
  });
  await assert.rejects(run, (error) => error.code === 1 && JSON.parse(error.stdout).error.code === "AWS_SWEEP_CONFIG" && !error.stderr);
});

test("a lost fixture create response is cleaned only with the exact create token", async () => {
  const sim = simulation({
    intercept({ operation }) {
      if (operation === "fixtureCreateCommitted") throw new Error("The create reply was lost.");
      return skip;
    },
  });
  const result = await runHarness(scope, { aws: sim.aws(), deployAws: sim.aws("AROADEPLOY") });
  assert.equal(result.error.code, "AWS_LIVE_FIXTURE");
  assert.deepEqual(result.cleanup, { ok: true });
  assert.equal(sim.stacks.size + sim.databases.size, 0);
  assert(!sim.calls.some(({ operation, input }) => operation === "getSecretValue" && !String(input.SecretId).includes("eden-live-absent-reader")));
  assert.deepEqual(sim.sent.map(({ operation }) => operation), ["createStack", "deleteStack"]);
  assert.equal(sim.sent[1].input.StackName, [...sim.removed.keys()][0]);
});

test("a matching fixture name and tags cannot substitute for a lost create token", async () => {
  const sim = simulation({
    intercept({ operation, input, state }) {
      if (operation === "fixtureCreateCommitted") {
        state.stacks.get(stackArn(input.StackName)).token = "not-this-create";
        throw new Error("The create reply was lost.");
      }
      return skip;
    },
  });
  const result = await runHarness(scope, { aws: sim.aws(), deployAws: sim.aws("AROADEPLOY") });
  assert.equal(result.error.code, "AWS_LIVE_FIXTURE");
  assert.equal(result.cleanup.ok, false);
  assert(result.cleanup.failures.includes("fixture-stack"));
  assert.deepEqual(sim.sent.map(({ operation }) => operation), ["createStack"]);
  assert.equal(sim.stacks.size, 1);
});

test("an indeterminate provider result keeps checked receipts at their path, replays destroy there, and deletes the run's Eden stack before the fixture", async (t) => {
  let repository = () => skip;
  const sim = simulation({ intercept: (call) => repository(call) });
  const writesSeen = [];
  let envFile, eden, deployCall;
  const result = await runHarness(scope, {
    aws: sim.aws(), deployAws: sim.aws("AROADEPLOY"), setupCli: () => ({ env: {} }),
    async launch(call) {
      const name = call.args[call.args.indexOf("--name") + 1];
      const preflight = call.command === "preflight";
      const scopeCheck = call.args[call.args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
      if (!preflight) {
        const { runId, expiresAt } = call.options.harnessTags;
        repository = edenRepository(harnessTags(runId, expiresAt));
        eden = addEdenStack(sim, harnessTags(runId, expiresAt), "eden-preview-" + runId.slice(0, 8));
        writesSeen.push(call.command);
        const records = join(call.project, ".eden", "eve-deploy", "providers", "aws");
        await mkdir(join(records, "generations", "g1", "container"), { recursive: true });
        await mkdir(join(records, "generations", "g1", "receipts"), { recursive: true });
        await writeFile(join(records, "intent.json"), JSON.stringify({ name }));
        await writeFile(join(records, "generations", "g1", "receipts", "0001-foundation-response.json"), JSON.stringify({ kind: "acknowledged" }));
        await writeFile(join(records, "generations", "g1", "container", "snapshot.txt"), "build output, not evidence");
        envFile = call.args[call.args.indexOf("--env-file") + 1];
        deployCall = call;
      }
      return {
        exit: 1, stderr: "", stdout: JSON.stringify({
          command: "eden " + call.command, ok: false, target: "aws", environment: "preview", name,
          checks: preflight ? [{ id: scopeCheck ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }] : [],
          warnings: [], candidate: null, error: {
            code: preflight ? (scopeCheck ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE") : "DEPLOY_INDETERMINATE",
            remediation: "Check the fixture setup.",
          },
        }),
      };
    },
  });
  const recovery = result.cleanup.recovery;
  if (recovery) t.after(() => rm(recovery.directory, { recursive: true, force: true }));
  assert.equal(result.error.providerCode, "DEPLOY_INDETERMINATE", JSON.stringify({ error: result.error, steps: result.steps, evidence: result.evidence, cleanup: result.cleanup && { failures: result.cleanup.failures, remaining: result.cleanup.remaining } }));
  assert.equal(result.cleanup.ok, false);
  assert.deepEqual(result.cleanup.failures, ["provider-reconciliation"]);
  assert.deepEqual(writesSeen, ["deploy"]);
  const deleted = sim.sent.filter(({ operation }) => operation === "deleteStack" || operation === "batchDeleteImage")
    .map(({ operation, input }) => [operation, input.StackName ?? "images"]);
  assert.deepEqual(deleted, [["deleteStack", eden], ["batchDeleteImage", "images"], ["deleteStack", eden], ["deleteStack", result.fixtureStackId]]);
  assert.equal(result.providerStackRemoved[0].id, eden);
  // The records stay in the project they were written in: the project id hashes that path, and destroy needs the run's tags.
  const config = deployCall.args[deployCall.args.indexOf("--aws-config") + 1];
  const destroyArgs = ["destroy", ...deployCall.args.slice(1, deployCall.args.indexOf("--env-file"))];
  assert.deepEqual(recovery, { directory: dirname(deployCall.project), project: deployCall.project, args: destroyArgs, options: deployCall.options });
  assert.deepEqual(destroyArgs, ["destroy", "--target", "aws", "--aws-config", config, "--project", deployCall.project,
    "--env", "preview", "--name", result.cleanup.remaining[0].selector.split("/")[1], "--json"]);
  assert.equal((await stat(recovery.directory)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(recovery.directory)).sort(), ["aws.json", "project", "recovery.json"]);
  assert.deepEqual(JSON.parse(await readFile(join(recovery.directory, "recovery.json"), "utf8")), {
    project: recovery.project, args: recovery.args, options: recovery.options,
  });
  assert.deepEqual(JSON.parse(await readFile(join(deployCall.project, ".eden", "eve-deploy", "providers", "aws", "intent.json"), "utf8")), {
    name: result.cleanup.remaining[0].selector.split("/")[1],
  });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(config, "utf8"))).sort(),
    ["account", "certificateArn", "dbSecurityGroup", "hostname", "profile", "region", "subnets", "vpc"]);
  await assertCleanRecords(recovery.directory, [fixturePassword]);
  assert(!JSON.stringify(result).includes(fixturePassword));
  await assert.rejects(stat(envFile), { code: "ENOENT" });
  // The documented recovery runs the provider's destroy from the kept project with the run's exact arguments and tags.
  const stub = await mkdtemp(join(tmpdir(), "eden-live-aws-stub-"));
  t.after(() => rm(stub, { recursive: true, force: true }));
  const entry = join(stub, "eve-aws-cli.js");
  await writeFile(entry, "export async function runEveAwsCli(argv, options) {\n" +
    "  process.stdout.write(JSON.stringify({ argv, options, cwd: process.cwd() }));\n  return 0;\n}\n");
  const replay = await recoverDestroy(recovery.directory, entry);
  assert.equal(replay.exit, 0);
  assert.deepEqual(JSON.parse(replay.stdout), { argv: destroyArgs, options: deployCall.options, cwd: await realpath(deployCall.project) });
  assert.equal(sim.stacks.size + sim.groups.size + sim.databases.size, 0);
  assert.deepEqual(result.evidence.map(({ command }) => command), ["deploy", "harness"]);
  const evidence = result.evidence[0].path;
  if (evidence) t.after(() => rm(evidence, { recursive: true, force: true }));
  const causes = await readFile(join(result.evidence[1].path, "step-causes.log"), "utf8");
  assert.match(causes, /^\S+ DEPLOY /u);
  assert(!causes.includes(fixturePassword));
  t.after(() => rm(result.evidence[1].path, { recursive: true, force: true }));
  assert.equal((await stat(evidence)).mode & 0o777, 0o700);
  const kept = JSON.parse(await readFile(join(evidence, "eden-deploy.json"), "utf8"));
  assert.equal(kept.error.code, "DEPLOY_INDETERMINATE");
  assert.equal(kept.checks.length, 0);
  const copied = join(evidence, "project", ".eden", "eve-deploy", "providers", "aws");
  assert.deepEqual(JSON.parse(await readFile(join(copied, "intent.json"), "utf8")), { name: kept.name });
  assert.deepEqual(JSON.parse(await readFile(join(copied, "generations", "g1", "receipts", "0001-foundation-response.json"), "utf8")), { kind: "acknowledged" });
  await assert.rejects(stat(join(copied, "generations", "g1", "container")), { code: "ENOENT" });
  assert.equal(await readFile(join(evidence, "eden-deploy.stderr.log"), "utf8"), "");
});

test("a canary in disposable build scratch never costs the replay journal: the records stay and recovery still replays", async (t) => {
  let repository = () => skip;
  const sim = simulation({ intercept: (call) => repository(call) });
  let deployCall;
  const result = await runHarness(scope, {
    aws: sim.aws(), deployAws: sim.aws("AROADEPLOY"), setupCli: () => ({ env: {} }),
    async launch(call) {
      const name = call.args[call.args.indexOf("--name") + 1];
      const preflight = call.command === "preflight";
      const scopeCheck = call.args[call.args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
      if (!preflight) {
        const { runId, expiresAt } = call.options.harnessTags;
        repository = edenRepository(harnessTags(runId, expiresAt));
        addEdenStack(sim, harnessTags(runId, expiresAt), "eden-preview-" + runId.slice(0, 8));
        const records = join(call.project, ".eden", "eve-deploy", "providers", "aws");
        await mkdir(join(records, "generations", "g1", "container"), { recursive: true });
        await writeFile(join(records, "intent.json"), JSON.stringify({ name }));
        // The build tree is disposable; a canary in it must not decide whether the journal survives.
        await writeFile(join(records, "generations", "g1", "container", "leak"), fixturePassword);
        deployCall = call;
      }
      return {
        exit: 1, stderr: "", stdout: JSON.stringify({
          command: "eden " + call.command, ok: false, target: "aws", environment: "preview", name,
          checks: preflight ? [{ id: scopeCheck ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }] : [],
          warnings: [], candidate: null, error: {
            code: preflight ? (scopeCheck ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE") : "DEPLOY_INDETERMINATE",
            remediation: "Check the fixture setup.",
          },
        }),
      };
    },
  });
  for (const path of [result.cleanup.recovery?.directory, ...(result.evidence ?? []).map(({ path }) => path)]) {
    if (path) t.after(() => rm(path, { recursive: true, force: true }));
  }
  assert.equal(result.cleanup.ok, false);
  assert.deepEqual(result.cleanup.failures, ["provider-reconciliation", "provider-build-scratch"]);
  const { recovery } = result.cleanup;
  assert.equal(recovery?.project, deployCall.project);
  assert.deepEqual(JSON.parse(await readFile(join(deployCall.project, ".eden", "eve-deploy", "providers", "aws", "intent.json"), "utf8")), {
    name: deployCall.args[deployCall.args.indexOf("--name") + 1],
  });
  assert(!JSON.stringify(result).includes(fixturePassword));
  const stub = await mkdtemp(join(tmpdir(), "eden-live-aws-stub-"));
  t.after(() => rm(stub, { recursive: true, force: true }));
  const entry = join(stub, "eve-aws-cli.js");
  await writeFile(entry, "export async function runEveAwsCli(argv, options) {\n" +
    "  process.stdout.write(JSON.stringify({ argv, options, cwd: process.cwd() }));\n  return 0;\n}\n");
  const replay = JSON.parse((await recoverDestroy(recovery.directory, entry)).stdout);
  assert.deepEqual(replay, { argv: recovery.args, options: deployCall.options, cwd: await realpath(deployCall.project) });
  assert.equal(replay.argv[0], "destroy");
});

test("an unreadable entry under the kept .eden records a cleanup failure and still reports the summary", async (t) => {
  if (process.getuid?.() === 0) return;
  let repository = () => skip;
  const sim = simulation({ intercept: (call) => repository(call) });
  let deployCall;
  const result = await runHarness(scope, {
    aws: sim.aws(), deployAws: sim.aws("AROADEPLOY"), setupCli: () => ({ env: {} }),
    async launch(call) {
      const name = call.args[call.args.indexOf("--name") + 1];
      const preflight = call.command === "preflight";
      const scopeCheck = call.args[call.args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
      if (!preflight) {
        const { runId, expiresAt } = call.options.harnessTags;
        repository = edenRepository(harnessTags(runId, expiresAt));
        addEdenStack(sim, harnessTags(runId, expiresAt), "eden-preview-" + runId.slice(0, 8));
        const records = join(call.project, ".eden", "eve-deploy", "providers", "aws");
        await mkdir(join(records, "generations", "g1"), { recursive: true });
        await writeFile(join(records, "intent.json"), JSON.stringify({ name }));
        const unreadable = join(records, "generations", "unreadable");
        await mkdir(unreadable);
        await chmod(unreadable, 0);
        deployCall = call;
      }
      return {
        exit: 1, stderr: "", stdout: JSON.stringify({
          command: "eden " + call.command, ok: false, target: "aws", environment: "preview", name,
          checks: preflight ? [{ id: scopeCheck ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }] : [],
          warnings: [], candidate: null, error: {
            code: preflight ? (scopeCheck ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE") : "DEPLOY_INDETERMINATE",
            remediation: "Check the fixture setup.",
          },
        }),
      };
    },
  });
  const unreadable = join(deployCall.project, ".eden", "eve-deploy", "providers", "aws", "generations", "unreadable");
  await chmod(unreadable, 0o700).catch(() => {});
  for (const path of [result.cleanup.recovery?.directory, ...(result.evidence ?? []).map(({ path }) => path)]) {
    if (path) t.after(() => rm(path, { recursive: true, force: true }));
  }
  assert.equal(result.ok, false);
  assert.equal(result.cleanup.ok, false);
  assert(result.cleanup.failures.includes("provider-receipts"), JSON.stringify(result.cleanup.failures));
  assert.equal(result.cleanup.recovery?.project, deployCall.project);
  assert(JSON.parse(await readFile(join(deployCall.project, ".eden", "eve-deploy", "providers", "aws", "intent.json"), "utf8")));
});

test("the harness's own secret files go first even when scratch preservation fails", async (t) => {
  if (process.getuid?.() === 0) return;
  let repository = () => skip;
  const sim = simulation({ intercept: (call) => repository(call) });
  let deployCall;
  await runHarness(scope, {
    aws: sim.aws(), deployAws: sim.aws("AROADEPLOY"), setupCli: () => ({ env: {} }),
    async launch(call) {
      const name = call.args[call.args.indexOf("--name") + 1];
      const preflight = call.command === "preflight";
      const scopeCheck = call.args[call.args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
      if (!preflight) {
        const { runId, expiresAt } = call.options.harnessTags;
        repository = edenRepository(harnessTags(runId, expiresAt));
        addEdenStack(sim, harnessTags(runId, expiresAt), "eden-preview-" + runId.slice(0, 8));
        const records = join(call.project, ".eden", "eve-deploy", "providers", "aws");
        await mkdir(records, { recursive: true });
        await writeFile(join(records, "intent.json"), JSON.stringify({ name }));
        // An entry the removal loop cannot delete: keepRecovery fails after the loop starts.
        const stubborn = join(call.project, "..", "stubborn");
        await mkdir(stubborn);
        await writeFile(join(stubborn, "inner"), "x");
        await chmod(stubborn, 0o555);
        deployCall = call;
      }
      return {
        exit: 1, stderr: "", stdout: JSON.stringify({
          command: "eden " + call.command, ok: false, target: "aws", environment: "preview", name,
          checks: preflight ? [{ id: scopeCheck ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }] : [],
          warnings: [], candidate: null, error: {
            code: preflight ? (scopeCheck ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE") : "DEPLOY_INDETERMINATE",
            remediation: "Check the fixture setup.",
          },
        }),
      };
    },
  });
  const stubborn = join(deployCall.project, "..", "stubborn");
  await chmod(stubborn, 0o755).catch(() => {});
  const scratch = join(deployCall.project, "..");
  t.after(() => rm(scratch, { recursive: true, force: true }));
  for (const file of ["runtime.env", "without-db.env"]) {
    await assert.rejects(stat(join(scratch, file)), { code: "ENOENT" }, file);
  }
  assert(JSON.parse(await readFile(join(deployCall.project, ".eden", "eve-deploy", "providers", "aws", "intent.json"), "utf8")));
  // The replay record is written before the scratch cleanup: the entry that could not be removed did not cost it.
  const replay = JSON.parse(await readFile(join(scratch, "recovery.json"), "utf8"));
  assert.equal(replay.project, deployCall.project);
  assert.deepEqual(replay.options, deployCall.options);
});

test("a refused Eden-stack cleanup after an indeterminate provider result keeps the fixture stack and lists both", async (t) => {
  let repository = () => skip;
  const sim = simulation({ intercept: (call) => repository(call) });
  let eden;
  const result = await runHarness(scope, {
    aws: sim.aws(), deployAws: sim.aws("AROADEPLOY"), setupCli: () => ({ env: {} }),
    async launch(call) {
      const name = call.args[call.args.indexOf("--name") + 1];
      const preflight = call.command === "preflight";
      const scopeCheck = call.args[call.args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
      if (!preflight) {
        const { runId, expiresAt } = call.options.harnessTags;
        // A target that is not one of the service's own tasks is registered behind its load balancer.
        repository = edenRepository(harnessTags(runId, expiresAt), { registered: "10.0.9.9" });
        eden = addEdenStack(sim, harnessTags(runId, expiresAt), "eden-preview-" + runId.slice(0, 8));
        const records = join(call.project, ".eden", "eve-deploy", "providers", "aws");
        await mkdir(records, { recursive: true });
        await writeFile(join(records, "intent.json"), JSON.stringify({ name }));
      }
      return {
        exit: 1, stderr: "", stdout: JSON.stringify({
          command: "eden " + call.command, ok: false, target: "aws", environment: "preview", name,
          checks: preflight ? [{ id: scopeCheck ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }] : [],
          warnings: [], candidate: null, error: {
            code: preflight ? (scopeCheck ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE") : "DEPLOY_INDETERMINATE",
            remediation: "Check the fixture setup.",
          },
        }),
      };
    },
  });
  for (const path of [result.cleanup.recovery?.directory, ...result.evidence.map(({ path }) => path)]) {
    if (path) t.after(() => rm(path, { recursive: true, force: true }));
  }
  assert.equal(result.cleanup.ok, false);
  assert(result.cleanup.failures.includes("provider-stack"), JSON.stringify(result.cleanup.failures));
  assert.deepEqual(sim.sent.filter(({ operation }) => operation === "deleteStack"), []);
  assert(sim.stacks.has(eden) && sim.stacks.has(result.fixtureStackId));
  assert(result.cleanup.remaining.some(({ kind }) => kind === "provider"));
  assert(result.cleanup.remaining.some(({ kind, id }) => kind === "stack" && id === result.fixtureStackId));
});

test("evidence kept for a failed provider call carries no runtime secret and names its path in the summary", async (t) => {
  const sim = simulation();
  let planted;
  const result = await runHarness(scope, {
    aws: sim.aws(), deployAws: sim.aws("AROADEPLOY"), setupCli: () => ({ env: {} }),
    async launch(call) {
      const name = call.args[call.args.indexOf("--name") + 1];
      const preflight = call.command === "preflight";
      const scopeCheck = call.args[call.args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
      if (!preflight) {
        const records = join(call.project, ".eden", "eve-deploy", "providers", "aws");
        await mkdir(records, { recursive: true });
        await writeFile(join(records, "intent.json"), `{"name":${JSON.stringify(name)},"leak":"${fixturePassword}"}`);
        planted = call.args[call.args.indexOf("--env-file") + 1];
      }
      return {
        exit: 1, stderr: "", stdout: JSON.stringify({
          command: "eden " + call.command, ok: false, target: "aws", environment: "preview", name,
          checks: preflight ? [{ id: scopeCheck ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }] : [], warnings: [], candidate: null,
          error: { code: preflight ? (scopeCheck ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE") : "EVE_AWS_OWNERSHIP_UNPROVEN",
            message: preflight ? "" : "The stack outputs do not match its independently proved native membership.", remediation: "Inspect the kept evidence." },
        }),
      };
    },
  });
  if (result.cleanup.recovery) t.after(() => rm(result.cleanup.recovery.directory, { recursive: true, force: true }));
  for (const { path } of result.evidence ?? []) t.after(() => rm(path, { recursive: true, force: true }));
  assert.equal(result.error.providerCode, "EVE_AWS_OWNERSHIP_UNPROVEN");
  const evidence = result.evidence[0].path;
  const kept = JSON.parse(await readFile(join(evidence, "eden-deploy.json"), "utf8"));
  assert.equal(kept.error.code, "EVE_AWS_OWNERSHIP_UNPROVEN");
  assert.equal(kept.error.message, "The stack outputs do not match its independently proved native membership.");
  assert.equal(kept.checks.length, 0);
  const copied = await readFile(join(evidence, "project", ".eden", "eve-deploy", "providers", "aws", "intent.json"), "utf8");
  assert(copied.includes("<redacted>") && !copied.includes(fixturePassword));
  await assertCleanRecords(evidence, [fixturePassword]);
  assert(!JSON.stringify(result).includes(fixturePassword));
  await assert.rejects(stat(planted), { code: "ENOENT" });
  assert.equal(sim.stacks.size + sim.groups.size + sim.databases.size, 0);
});

test("a failed provider call whose output carries a secret still leaves redacted evidence and its provider code, and still fails", async (t) => {
  const sim = simulation();
  const result = await runHarness(scope, {
    aws: sim.aws(), deployAws: sim.aws("AROADEPLOY"), setupCli: () => ({ env: {} }),
    async launch(call) {
      const name = call.args[call.args.indexOf("--name") + 1];
      const preflight = call.command === "preflight";
      const scopeCheck = call.args[call.args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
      if (!preflight) {
        const records = join(call.project, ".eden", "eve-deploy", "providers", "aws");
        await mkdir(records, { recursive: true });
        await writeFile(join(records, "intent.json"), JSON.stringify({ name }));
      }
      return {
        exit: 1, stderr: preflight ? "" : `connection string postgresql://eden:${fixturePassword}@db:5432/eden\n`, stdout: JSON.stringify({
          command: "eden " + call.command, ok: false, target: "aws", environment: "preview", name,
          checks: preflight ? [{ id: scopeCheck ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }] : [], warnings: [], candidate: null,
          error: { code: preflight ? (scopeCheck ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE") : "EVE_AWS_OWNERSHIP_UNPROVEN",
            message: preflight ? "" : `The secret ${fixturePassword} was echoed.`, remediation: "Inspect the kept evidence." },
        }),
      };
    },
  });
  for (const { path } of result.evidence ?? []) t.after(() => rm(path, { recursive: true, force: true }));
  if (result.cleanup?.recovery) t.after(() => rm(result.cleanup.recovery.directory, { recursive: true, force: true }));
  assert.equal(result.error.code, "AWS_LIVE_DEPLOY");
  assert.equal(result.error.providerCode, "EVE_AWS_OWNERSHIP_UNPROVEN");
  assert.deepEqual(result.evidence.map(({ command }) => command), ["deploy", "harness"]);
  const evidence = result.evidence[0].path;
  const causes = await readFile(join(result.evidence[1].path, "step-causes.log"), "utf8");
  assert.match(causes, / DEPLOY AssertionError: A runtime secret appeared in Eden invocation output\./u);
  const kept = await readFile(join(evidence, "eden-deploy.json"), "utf8");
  assert(kept.includes("EVE_AWS_OWNERSHIP_UNPROVEN") && kept.includes("<redacted>") && !kept.includes(fixturePassword));
  const err = await readFile(join(evidence, "eden-deploy.stderr.log"), "utf8");
  assert(err.includes("<redacted>") && !err.includes(fixturePassword));
  await assertCleanRecords(evidence, [fixturePassword]);
  assert(!JSON.stringify(result).includes(fixturePassword));
  assert.equal(sim.stacks.size + sim.groups.size + sim.databases.size, 0);
});

test("without the provider the harness reaches deploy, fails with its stable code, and empties the simulator", async () => {
  const sim = simulation();
  const commands = [];
  let scratchEnv;
  const result = await runHarness(scope, {
    aws: sim.aws(), deployAws: sim.aws("AROADEPLOY"), setupCli: () => ({ env: {} }),
    async launch(call) {
      commands.push(call.command);
      const args = call.args;
      const file = args[args.indexOf("--env-file") + 1];
      const env = await readFile(file, "utf8");
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert(!JSON.stringify([args, call.options]).includes(fixturePassword));
      assert.equal(sim.databases.size, 1);
      if (call.command === "deploy") {
        assert.deepEqual(Object.keys(call.options), ["harnessTags"]);
        scratchEnv = file;
        assert.match(env, /WORKFLOW_POSTGRES_URL=postgresql:\/\/.*sslmode=verify-full&sslrootcert=%2Fworkspace%2Frds-roots.crt/u);
        return launchProvider(call, join(call.project, "provider-not-built.mjs"));
      }
      const scopeCheck = args[args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
      if (!scopeCheck) assert(!env.includes("WORKFLOW_POSTGRES_URL="));
      const code = scopeCheck ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE";
      return {
        exit: 1, stderr: "", stdout: JSON.stringify({
          command: "eden preflight", ok: false, target: "aws", environment: "preview", name: args[args.indexOf("--name") + 1],
          checks: [{ id: scopeCheck ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }], warnings: [], candidate: null,
          error: { code, remediation: "Check the fixture setup." },
        }),
      };
    },
  });
  assert.deepEqual(commands, ["preflight", "preflight", "deploy"]);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "AWS_LIVE_DEPLOY");
  assert.equal(result.error.providerCode, "INTERNAL_PROVIDER_NOT_BUILT");
  assert.ok(result.error.remediation);
  assert.deepEqual(result.cleanup, { ok: true });
  assert(result.startSweep.ok && result.endSweep.ok && !JSON.stringify(result).includes(fixturePassword));
  assert.equal(sim.stacks.size + sim.files.size + sim.groups.size + sim.databases.size, 0);
  await assert.rejects(stat(scratchEnv), { code: "ENOENT" });
  assert.deepEqual(sim.sent.map(({ operation }) => operation), [
    "createStack", "createLogGroup", "createLogGroup", "deleteStack", "deleteLogGroup", "deleteLogGroup",
  ]);
});

for (const scenario of [
  "definition", "override", "image", "failed admission", "unproved absence", "disk", "removal", "pull failure", "listing failure",
  "shared reference", "survivor", "retention mismatch", "secret stop code",
]) {
  test(`teardown after a simulated deploy: ${scenario}`, async (t) => {
    const repository = "disposable";
    const cluster = ecsArn("cluster/disposable");
    const service = ecsArn("service/disposable/eve");
    const definition = ecsArn("task-definition/disposable:1");
    const migration = ecsArn("task-definition/disposable-migration:1");
    const connectivity = ecsArn("task-definition/disposable-connectivity:1");
    const taskArn = ecsArn("task/disposable/" + "1".repeat(32));
    const balancer = elbArn("loadbalancer/app/disposable/11111111");
    const target = elbArn("targetgroup/disposable/22222222");
    const albDns = "disposable.us-east-1.elb.amazonaws.com";
    const address = "192.0.2.10";
    const filesystem = "fs-0123456789abcdef0";
    const accessPoint = "fsap-0123456789abcdef0";
    const mounts = ["fsmt-0123456789abcdef0", "fsmt-0123456789abcdef1"];
    const listener = elbArn("listener/net/disposable/33333333/44444444");
    const rule = elbArn("listener-rule/net/disposable/33333333/44444444/55555555");
    const executionRole = "disposable-execution";
    const taskRole = "disposable-task";
    const registry = `${scope.account}.dkr.ecr.${scope.region}.amazonaws.com`;
    const registryToken = "synthetic.registry%token.31";
    const logName = "/eden/provider-retention";
    const log = groupArn(logName);
    const runtimeSecret = secretArn.replace("rds!db-synthetic", "disposable");
    const imageId = "sha256:" + "2".repeat(64);
    const imageManifest = JSON.stringify({ schemaVersion: 2, config: { digest: imageId }, layers: [{ digest: "sha256:" + "1".repeat(64) }] });
    const imageDigest = "sha256:" + createHash("sha256").update(imageManifest).digest("hex");
    const reference = `${registry}/${repository}@${imageDigest}`;
    const secretStop = scenario === "secret stop code";
    const unproved = scenario === "unproved absence" || secretStop;
    const mismatch = scenario === "retention mismatch";
    const safeEnvironment = ["failed admission", "unproved absence", "shared reference", "survivor", "retention mismatch", "secret stop code"]
      .includes(scenario);
    const refusal = ["disk", "removal", "pull failure", "listing failure", "survivor"].includes(scenario) ? scenario : undefined;
    const commands = [], inspected = [], scanned = [], pulled = [], removed = [], capacity = [], configs = [];
    const engine = new Set(), references = new Set();
    // A reference the engine already held before the pull is never removed afterwards.
    const sharedReference = scenario === "shared reference";
    if (sharedReference) { engine.add(imageId); references.add(reference); }
    let stackId, taskTags, fixtureId, scratch, watch, stopped = false;
    const sim = simulation({
      intercept({ operation, input }) {
        switch (operation) {
        case "getAuthorizationToken":
          // The readers' preflight login happens before any disk check; the pull's own login needs the disk floor first.
          assert(scenario !== "disk" || capacity.length === 0, "No login is requested without the disk floor.");
          assert.deepEqual(input, {});
          return { authorizationData: [{ proxyEndpoint: "https://" + registry,
            authorizationToken: Buffer.from("AWS:" + registryToken).toString("base64") }] };
        case "describeLoadBalancers":
          assert.deepEqual(input, { LoadBalancerArns: [balancer] });
          if (stopped) throw fault("LoadBalancerNotFound", 400);
          return { LoadBalancers: [{ LoadBalancerArn: balancer, DNSName: albDns, Scheme: "internet-facing", VpcId: scope.vpc }] };
        case "describeTargetGroups":
          assert(stopped);
          assert.deepEqual(input, { TargetGroupArns: [target] });
          throw fault("TargetGroupNotFound", 400);
        case "describeTargetHealth":
          assert.deepEqual(input, { TargetGroupArn: target });
          return { TargetHealthDescriptions: [{ Target: { Id: address, Port: 8080 }, TargetHealth: { State: "healthy" } }] };
        case "describeServices":
          assert.deepEqual(input, { cluster, services: [service] });
          return stopped ? { services: [], failures: [{ arn: service, reason: "MISSING" }] } : {
            failures: [], services: [{
              clusterArn: cluster, serviceArn: service, serviceName: "eve", taskDefinition: definition, status: "ACTIVE",
              desiredCount: 1, pendingCount: 0, runningCount: 1, deployments: [{ status: "PRIMARY", rolloutState: "COMPLETED" }],
            }],
          };
        case "describeClusters":
          assert(stopped);
          assert.deepEqual(input, { clusters: [cluster] });
          return { clusters: [], failures: [{ arn: cluster, reason: "MISSING" }] };
        case "listTasks":
          assert.equal(input.cluster, cluster);
          return { taskArns: input.desiredStatus === (stopped ? "STOPPED" : "RUNNING") ? [taskArn] : [] };
        case "describeTasks": {
          assert.equal(input.cluster, cluster);
          assert.deepEqual(input.tasks, [taskArn]);
          const status = stopped ? "STOPPED" : "RUNNING";
          return { failures: [], tasks: [{
            taskArn, clusterArn: cluster, group: "service:eve", taskDefinitionArn: definition, tags: taskTags,
            lastStatus: status, desiredStatus: status, ...(stopped && { stopCode: secretStop ? "ServiceSchedulerInitiated " + fixturePassword : "ServiceSchedulerInitiated" }),
            containers: [{ name: "eve", imageDigest, ...(stopped && { exitCode: 0 }) }],
            attachments: [{ type: "ElasticNetworkInterface", details: [{ name: "privateIPv4Address", value: address }] }],
            overrides: scenario === "override" ? { containerOverrides: [{ name: "eve", environment: [
              { name: "NODE_OPTIONS", value: "--trace-warnings" },
            ] }] } : undefined,
          }] };
        }
        case "describeTaskDefinition": {
          const id = input.taskDefinition;
          assert([definition, migration, connectivity].includes(id));
          const container = { name: "eve" };
          const td = { taskDefinitionArn: id, containerDefinitions: [container] };
          if (id === definition) {
            container.secrets = ["WORKFLOW_POSTGRES_URL", "EVE_COMPAT_AUTH_TOKEN"].map((name) => ({
              name, valueFrom: `${runtimeSecret}:${name}::${uuid}`,
            }));
            container.mountPoints = [{ sourceVolume: "sessions", containerPath: "/workspace/.eve/sandbox-cache/just-bash/sessions" }];
            td.cpu = "256";
            td.memory = "1024";
            td.volumes = [{ name: "sessions", efsVolumeConfiguration: {
              fileSystemId: filesystem, authorizationConfig: { accessPointId: accessPoint, iam: "ENABLED" }, transitEncryption: "ENABLED",
            } }];
            if (scenario === "definition") container.environment = [{ name: "NODE_TLS_REJECT_UNAUTHORIZED", value: "0" }];
          }
          return { taskDefinition: td, tags: taskTags };
        }
        case "listTaskDefinitions":
          assert(stopped && [repository, "disposable-migration", "disposable-connectivity"].includes(input.familyPrefix));
          assert.deepEqual(input, { familyPrefix: input.familyPrefix, status: "ACTIVE" });
          return { taskDefinitionArns: [] };
        // Native absence after the delete, one refusal per member kind the provider's template can emit.
        case "describeAccessPoints":
          if (input.AccessPointId === undefined) return skip;
          assert(stopped && input.AccessPointId === accessPoint);
          if (scenario === "survivor") return { AccessPoints: [{ AccessPointId: accessPoint, FileSystemId: filesystem }] };
          throw fault("AccessPointNotFound", 404);
        case "describeMountTargets":
          if (input.MountTargetId === undefined) return skip;
          assert(stopped && mounts.includes(input.MountTargetId));
          throw fault("MountTargetNotFound", 404);
        case "describeListeners":
          if (input.ListenerArns === undefined) return skip;
          assert(stopped && input.ListenerArns.length === 1 && input.ListenerArns[0] === listener);
          throw fault("ListenerNotFound", 400);
        case "describeRules":
          if (input.RuleArns === undefined) return skip;
          assert(stopped && input.RuleArns.length === 1 && input.RuleArns[0] === rule);
          throw fault("RuleNotFound", 400);
        // IAM is readable only under the deploy identity, as the fixture identity carries no IAM permissions.
        case "getRole":
          if (input.deployIdentity !== true) throw fault("AccessDenied", 403);
          assert(stopped && [executionRole, taskRole].includes(input.RoleName));
          throw fault("NoSuchEntity", 404, "Role not found for " + input.RoleName);
        case "getRolePolicy":
          if (input.deployIdentity !== true) throw fault("AccessDenied", 403);
          assert(stopped && input.RoleName === taskRole && input.PolicyName === "eden-sessions");
          throw fault("NoSuchEntityException", 404, "The policy with name eden-sessions cannot be found.");
        case "describeSecurityGroupRules":
          if (input.SecurityGroupRuleIds === undefined) return skip;
          assert(stopped && input.SecurityGroupRuleIds.length === 1 && /^sgr-[0-9a-f]+$/u.test(input.SecurityGroupRuleIds[0]));
          throw fault("InvalidSecurityGroupRuleId.NotFound", 400, "Invalid id: " + input.SecurityGroupRuleIds[0]);
        case "describeSecurityGroups":
          if (!stopped || !input.GroupIds?.every((id) => /^sg-0123456789abcdef[345]$/u.test(id))) return skip;
          assert.equal(input.GroupIds.length, 1);
          throw fault("InvalidGroup.NotFound", 400, "Invalid id: " + input.GroupIds[0]);
        case "batchGetImage":
          assert.deepEqual(input, { repositoryName: repository, imageIds: [{ imageDigest }] });
          return { failures: [], images: [{ repositoryName: repository, imageId: { imageDigest }, imageManifest }] };
        case "describeRepositories":
          assert(stopped);
          assert.deepEqual(input, { repositoryNames: [repository] });
          if (unproved) throw fault("NotFound", 404);
          throw fault("RepositoryNotFoundException", 400);
        case "describeSecret":
          if (input.SecretId !== runtimeSecret) return skip;
          assert(stopped);
          throw fault("ResourceNotFoundException", 400);
        case "filterLogEvents":
          assert.deepEqual(input, { logGroupIdentifier: log });
          return { events: [] };
        default:
          return skip;
        }
      },
    });
    const foreign = sim.addGroup("/other/application", {});
    const result = await runHarness(scope, {
      aws: sim.aws(),
      deployAws: { region: scope.region, call: (service, operation, input) =>
        sim.aws("AROADEPLOY").call(service, operation, service === "iam" ? { ...input, deployIdentity: true } : input) },
      absenceTimeout: 300,
      app: {
        health: () => Date.now(),
        admit: () => { throw new Error("Simulated admission refusal after deploy."); },
      },
      async setupCli(dir) {
        scratch = dir;
        watch = { needles: join(dir, "canaries"), seen: join(dir, "seen"), leak: join(dir, "leak") };
        await writeFile(watch.needles, "synthetic\n", { mode: 0o600 });
        await writeFile(watch.seen, "");
        return {
          env: {}, watch, endpoint: "unix:///private/var/run/docker.sock", scanImage: (id) => scanned.push(id),
          free: async (dir) => { capacity.push(dir); return refusal === "disk" ? 1024 ** 3 : 16 * 1024 ** 3; },
          docker: {
            inspect(kind, id) {
              inspected.push({ kind, id });
              return { Id: imageId, RepoDigests: [reference],
                Config: { Env: ["image", "removal"].includes(scenario) ? ["NODE_OPTIONS=--trace-warnings"] : ["NODE_ENV=production"] } };
            },
            async docker(args, options) {
              if (args[0] === "login") throw new Error("No docker login: the entry is written by hand into the private config.");
              if (args[0] === "--host") {
                // The validated endpoint travels with the private config, so the pull reaches the same engine as inspect and removal.
                assert.equal(args[1], "unix:///private/var/run/docker.sock");
                args = args.slice(2);
              }
              if (args[0] === "pull") {
                assert.deepEqual(args, ["pull", reference]);
                assert(options.env.DOCKER_CONFIG.startsWith(scratch + "/") && options.timeout >= 20 * 60_000);
                // The private config names no credential helper and holds the registry entry itself, readable by its owner only.
                const file = join(options.env.DOCKER_CONFIG, "config.json");
                const config = JSON.parse(await readFile(file, "utf8"));
                assert.deepEqual(config, { auths: { [registry]: { auth: Buffer.from("AWS:" + registryToken).toString("base64") } } });
                assert.equal((await stat(file)).mode & 0o777, 0o600);
                configs.push(file);
                pulled.push(reference);
                engine.add(imageId);
                references.add(reference);
                if (["pull failure", "listing failure"].includes(refusal)) throw new Error("simulated pull failure after the image landed");
                return imageDigest;
              }
              assert(!args.includes("--host"), "Removal keeps the user's engine configuration.");
              if (args[0] === "image" && args[1] === "ls") {
                assert.deepEqual(args, ["image", "ls", "--digests", "--format", "{{.Repository}}@{{.Digest}}"]);
                return [...references].join("\n");
              }
              if (args[2] === reference) {
                assert.deepEqual(args, ["image", "rm", reference]);
                if (refusal === "removal") throw new Error("simulated removal failure");
                assert(references.delete(reference));
                if (![...references].length) engine.delete(imageId);
                removed.push(reference);
                return "Untagged: " + reference;
              }
              assert.deepEqual(args, ["image", "rm", "--no-prune", imageId]);
              engine.delete(imageId);
              removed.push(imageId);
              return "Deleted: " + imageId;
            },
            async list(kind) {
              assert.equal(kind, "image");
              // After a failed pull, the listing that proves the image's presence can fail too.
              if (refusal === "listing failure" && pulled.length > 0) throw new Error("simulated listing failure");
              return new Set(engine);
            },
          },
        };
      },
      async launch({ command, args, options, project }) {
        commands.push(command);
        const name = args[args.indexOf("--name") + 1];
        const send = (value) => ({
          exit: value.ok ? 0 : 1, stderr: "", stdout: JSON.stringify({
            command: "eden " + command, target: "aws", name, environment: "preview", checks: [], warnings: [], ...value,
          }),
        });
        if (command === "preflight") {
          const wrongScope = args[args.indexOf("--aws-config") + 1].endsWith("wrong-account.json");
          return send({ ok: false, candidate: null, checks: [{ id: wrongScope ? "AWS-ACCESS" : "AWS-NETWORK", status: "failed" }],
            error: {
              code: wrongScope ? "EVE_AWS_SCOPE_MISMATCH" : "EVE_AWS_POSTGRES_UNAVAILABLE", remediation: "Check the fixture setup.",
            } });
        }
        const retained = [filesystem, log].map((id) => ({ id, reason: "fixture retention" }));
        if (command === "destroy") {
          assert(!args.includes("--env-file"));
          for (const path of [join(scratch, "runtime.env"), join(scratch, "without-db.env"), watch.needles]) {
            await assert.rejects(stat(path), { code: "ENOENT" });
          }
          assert.equal(sim.databases.size, 1);
          assert(sim.stacks.has(fixtureId) && sim.groups.has(foreign));
          assert(sim.files.has(filesystem) && sim.groups.has(log));
          for (const suffix of ["manager", "expiry"]) assert(sim.groups.has(groupArn(`/eden/${name}-foreign-${suffix}`)));
          // The rerun must list exactly what the first destroy listed; an extra id is not matching retention.
          if (stopped) return send({ ok: true, status: "absent", retained: mismatch ? [...retained, { id: "fs-0fedcba987654321f", reason: "fixture retention" }] : retained });
          await sim.aws("AROADEPLOY").call("cfn", "deleteStack", { StackName: stackId, ClientRequestToken: uuid });
          stopped = true;
          return send({ ok: true, status: "destroyed", retained });
        }
        assert.equal(command, "deploy");
        assert.equal(dirname(project), scratch);
        fixtureId = [...sim.stacks.keys()][0];
        const labels = harnessTags(options.harnessTags.runId, options.harnessTags.expiresAt);
        taskTags = Object.entries(labels).map(([key, value]) => ({ key, value }));
        const out = {
          DesiredCount: "1", OperationNonce: "deployed",
          ClusterArn: cluster, ServiceArn: service, ServiceTaskDefinitionArn: definition,
          MigrationTaskDefinitionArn: migration, ConnectivityTaskDefinitionArn: connectivity,
          FileSystemId: filesystem, LogGroupName: logName, RuntimeSecretArn: runtimeSecret,
          AccessPointId: accessPoint, TargetGroupArn: target, AlbDnsName: albDns,
          RepositoryArn: `arn:aws:ecr:${scope.region}:${scope.account}:repository/${repository}`,
          RepositoryUri: `${scope.account}.dkr.ecr.${scope.region}.amazonaws.com/${repository}`,
        };
        // Shaped like a real provider stack: every resource type the template emits, under its own logical names.
        stackId = sim.addStack(name, { ...labels, "dev.eden.manager": "eden", "dev.eden.provider": "aws", "dev.eden.name": name }, [
          stackMember("Repository", "AWS::ECR::Repository", repository),
          stackMember("Cluster", "AWS::ECS::Cluster", "disposable"),
          stackMember("Service", "AWS::ECS::Service", service),
          stackMember("ServiceDefinition", "AWS::ECS::TaskDefinition", definition),
          stackMember("MigrationDefinition", "AWS::ECS::TaskDefinition", migration),
          stackMember("ConnectivityDefinition", "AWS::ECS::TaskDefinition", connectivity),
          stackMember("FileSystem", "AWS::EFS::FileSystem", filesystem),
          stackMember("LogGroup", "AWS::Logs::LogGroup", logName),
          stackMember("RuntimeSecret", "AWS::SecretsManager::Secret", runtimeSecret),
          stackMember("Alb", "AWS::ElasticLoadBalancingV2::LoadBalancer", balancer),
          stackMember("Listener", "AWS::ElasticLoadBalancingV2::Listener", listener),
          stackMember("Route", "AWS::ElasticLoadBalancingV2::ListenerRule", rule),
          stackMember("Targets", "AWS::ElasticLoadBalancingV2::TargetGroup", target),
          stackMember("AccessPoint", "AWS::EFS::AccessPoint", accessPoint),
          stackMember("MountA", "AWS::EFS::MountTarget", mounts[0]),
          stackMember("MountB", "AWS::EFS::MountTarget", mounts[1]),
          stackMember("ExecutionRole", "AWS::IAM::Role", executionRole),
          stackMember("TaskRole", "AWS::IAM::Role", taskRole),
          stackMember("TaskMountPolicy", "AWS::IAM::RolePolicy", "eden-sessions|" + taskRole),
          stackMember("TaskSecurityGroup", "AWS::EC2::SecurityGroup", "sg-0123456789abcdef3"),
          stackMember("AlbSecurityGroup", "AWS::EC2::SecurityGroup", "sg-0123456789abcdef4"),
          stackMember("EfsSecurityGroup", "AWS::EC2::SecurityGroup", "sg-0123456789abcdef5"),
          stackMember("TaskIngress", "AWS::EC2::SecurityGroupIngress", "sgr-0123456789abcdef0"),
        ]);
        sim.stacks.get(stackId).Outputs = Object.entries(out).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }));
        sim.addFile(filesystem, labels);
        sim.files.get(filesystem).Encrypted = true;
        sim.addGroup(logName, labels);
        const records = join(project, ".eden", "eve-deploy", "providers", "aws");
        await mkdir(records, { recursive: true });
        await writeFile(join(records, "intent.json"), JSON.stringify({ stackId }));
        return send({
          ok: true, retained, candidate: { generationId: "success", sourceDigest: imageDigest, outputDigest: imageDigest },
          deployment: {
            status: "deployed", origin: "https://" + scope.hostname, stackId, taskArn, taskDefinitionArn: definition, imageDigest,
            dns: { status: "verified", record: { name: scope.hostname, type: "CNAME", value: albDns } },
          },
        });
      },
    });
    if (result.cleanup.recovery) t.after(() => rm(result.cleanup.recovery.directory, { recursive: true, force: true }));
    assert.equal(result.ok, false);
    if (secretStop) {
      // A canary in the summary replaces it, but the kept recovery directory is still named.
      assert.deepEqual(result, { ok: false, error: result.error, cleanup: { ok: false, recovery: { directory: scratch } } });
      assert.equal(result.error.code, "AWS_LIVE_SECRETS");
      assert.deepEqual((await readdir(scratch)).sort(), ["aws.json", "project", "recovery.json"]);
      return;
    }
    assert.equal(result.error.code, safeEnvironment ? "AWS_LIVE_SESSION" : "AWS_LIVE_SECRETS");
    assert.deepEqual(result.deployments.map((deployment) => deployment.stackId), [stackId]);
    assert.deepEqual(commands, ["preflight", "preflight", "deploy", "destroy", "destroy"]);
    assert.deepEqual(inspected, ["image", "removal"].includes(scenario) || safeEnvironment ? [{ kind: "image", id: imageId }] : []);
    assert.deepEqual(scanned, safeEnvironment ? [imageId] : []);
    const pullExpected = ["image", "removal", "failed admission", "unproved absence", "pull failure", "listing failure",
      "shared reference", "survivor", "retention mismatch"].includes(scenario);
    assert.deepEqual(pulled, pullExpected ? [reference] : []);
    assert(sim.calls.filter(({ operation }) => operation === "getAuthorizationToken").every(({ principal }) => principal === "AROAFIXTURE"));
    // Removing the pull's only reference deletes the image with it, as on the engine; the id itself is never removed directly
    // here, and a reference the engine already held is never removed.
    assert.deepEqual(removed, ["image", "failed admission", "unproved absence", "survivor", "pull failure", "retention mismatch"].includes(scenario)
      ? [reference] : []);
    if (sharedReference) assert(references.has(reference) && engine.has(imageId));
    // The image is gone unless its removal failed or could not be proved, which the step then reports, or it was the engine's
    // own; the private config never outlives the step.
    assert.deepEqual([...engine], ["removal", "listing failure"].includes(refusal) || sharedReference ? [imageId] : []);
    for (const file of configs) await assert.rejects(stat(file), { code: "ENOENT" });
    assert.deepEqual(capacity, pullExpected || refusal === "disk" ? [scratch] : []);
    if (refusal !== undefined) {
      const causes = await readFile(join(result.evidence.find(({ command }) => command === "harness").path, "step-causes.log"), "utf8");
      const expected = {
        disk: /^\S+ SECRETS AssertionError: The scratch volume has less than 8 GiB free before the image pull\.$/mu,
        removal: /^\S+ SECRETS AssertionError: [\s\S]*Also: simulated removal failure$/mu,
        "pull failure": /^\S+ SECRETS Error: simulated pull failure after the image landed$/mu,
        "listing failure": /^\S+ SECRETS Error: simulated pull failure after the image landed Also: simulated listing failure$/mu,
        survivor: /^\S+ CLEANUP provider-destroy Error: Native absence is not proved for AccessPoint\.$/mu,
      }[refusal];
      assert.match(causes, expected);
    }
    assert.deepEqual(result.destroyResults, [
      { command: "destroy", status: "destroyed", ok: true, retained: [filesystem, log] },
      { command: "destroy-rerun", status: "absent", ok: true, retained: [filesystem, log, ...(mismatch ? ["fs-0fedcba987654321f"] : [])] },
    ]);
    assert(!JSON.stringify(result).includes(registryToken));
    assert.deepEqual(result.exits, [{ taskArn, code: "ServiceSchedulerInitiated", exits: [0] }]);
    assert(!JSON.stringify(result).includes(fixturePassword));
    assert.equal(sim.stacks.size + sim.databases.size, 0);
    assert.deepEqual(sim.sent.filter(({ operation }) => operation === "deleteStack").map(({ input }) => input.StackName), [
      stackId, fixtureId,
    ]);
    const name = sim.removed.get(stackId).StackName;
    const deletedGroups = sim.sent.filter(({ operation }) => operation === "deleteLogGroup").map(({ input }) => input.logGroupName);
    const lookalikes = [`/eden/${name}-foreign-manager`, `/eden/${name}-foreign-expiry`];
    const kept = unproved || refusal === "survivor" || mismatch;
    if (kept) {
      assert.equal(result.cleanup.ok, false);
      assert.deepEqual(result.cleanup.failures, ["provider-destroy", "provider-reconciliation", "end-sweep"]);
      // Eden answered destroyed, so the provider is not listed; what stays is what still exists, including a native resource
      // the harness's own proof found alive.
      assert.deepEqual(result.cleanup.remaining, [
        ...(refusal === "survivor" ? [{ kind: "native", type: "AWS::EFS::AccessPoint", logical: "AccessPoint", id: accessPoint }] : []),
        { kind: "efs", id: filesystem }, { kind: "logs", id: log },
      ]);
      if (unproved || mismatch) {
        const causes = await readFile(join(result.evidence.find(({ command }) => command === "harness").path, "step-causes.log"), "utf8");
        assert.match(causes, unproved ? /^\S+ CLEANUP provider-destroy NotFound: stub fault$/mu
          : /^\S+ CLEANUP provider-destroy AssertionError: The destroy rerun did not list the same retained ids\.$/mu);
      }
      // The records stay where the provider wrote them, next to the config, with nothing else kept from scratch.
      const { recovery } = result.cleanup;
      assert.deepEqual([recovery.directory, recovery.project], [scratch, join(scratch, "project")]);
      assert.deepEqual((await readdir(scratch)).sort(), ["aws.json", "project", "recovery.json"]);
      assert.deepEqual(JSON.parse(await readFile(join(recovery.project, ".eden", "eve-deploy", "providers", "aws", "intent.json"), "utf8")), { stackId });
      assert.deepEqual(deletedGroups, lookalikes);
      assert.deepEqual([...sim.files.keys()], [filesystem]);
      assert.deepEqual([...sim.groups.keys()], [foreign, log]);
      assert(!sim.sent.some(({ operation }) => operation === "deleteFileSystem"));
    } else {
      assert.deepEqual(result.cleanup, { ok: true });
      assert.deepEqual(result.endSweep.runResources, []);
      assert.deepEqual(deletedGroups, [logName, ...lookalikes]);
      const harness = result.evidence.find(({ command }) => command === "harness");
      const exported = harness && JSON.parse(await readFile(join(harness.path, (await readdir(harness.path))[0]), "utf8"));
      assert.deepEqual(exported, { logGroup: log, events: [] });
      for (const { path } of result.evidence ?? []) t.after(() => rm(path, { recursive: true, force: true }));
      assert.deepEqual(sim.sent.filter(({ operation }) => operation === "deleteFileSystem").map(({ input }) => input.FileSystemId), [filesystem]);
      assert.equal(sim.files.size, 0);
      assert.deepEqual([...sim.groups.keys()], [foreign]);
    }
    if (!kept) await assert.rejects(stat(scratch), { code: "ENOENT" });
  });
}

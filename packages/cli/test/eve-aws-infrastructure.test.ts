import { expect, test } from "vitest";

import { AwsRequestFailure, type AwsData, type AwsRead } from "../src/eve-aws-api.js";
import { parseAwsConfig } from "../src/eve-aws-config.js";
import { verifyAwsInfrastructure } from "../src/eve-aws-infrastructure.js";
import type { AwsStack } from "../src/eve-aws-stack.js";
import type { AwsNativeIdentity } from "../src/eve-aws-state.js";
import type { AwsStackInput } from "../src/eve-aws-template.js";
import { awsInfrastructureFixture } from "./fixtures/aws-infrastructure.js";

const selector: AwsStackInput = {
  config: parseAwsConfig(JSON.stringify({
    account: "123456789012", region: "us-east-1", vpc: "vpc-01234567",
    subnets: ["subnet-01234567", "subnet-89abcdef"], hostname: "example.eden.test",
    certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/11111111-1111-4111-8111-111111111111",
    dbSecurityGroup: "sg-ffffeeee",
  })),
  identity: {
    projectId: "a".repeat(64), instance: "11111111-1111-4111-8111-111111111111", environment: "preview", name: "infra",
  },
};
const { config } = selector;
const nonce = "22222222-2222-4222-8222-222222222222";
const newNonce = "33333333-3333-4333-8333-333333333333";
const { ids, arn, elbArn, albPath, albDns, taskEni, taskIp, taskRoleArn, created, albEni } = awsInfrastructureFixture(selector, nonce);

function fixture(operation = nonce, serving = false) {
  const { stack, template, members, read, responses } = awsInfrastructureFixture(selector, operation, serving);
  const verify = (options: {
    read?: AwsRead; stack?: AwsStack; members?: Readonly<Record<string, AwsNativeIdentity>>; allowed?: readonly string[];
  } = {}) => verifyAwsInfrastructure(
    selector, options.stack ?? stack, template, options.members ?? members, options.read ?? read, options.allowed ?? (serving ? [taskEni] : []),
  );
  return { stack, members, read, responses, verify };
}

const unproved = expect.objectContaining({ code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.any(String) });
const drifted = expect.objectContaining({ code: "EVE_AWS_DRIFT", remediation: expect.any(String) });

test("proves the AWS stack, including paginated children, and returns only known targets and task attachments", async () => {
  const live = fixture(nonce, true);
  const active = await live.verify();
  expect(active.albDnsName).toBe(albDns);
  expect(active.targets).toEqual([{ Target: { Id: taskIp, Port: 8080 }, TargetHealth: { State: "healthy" } }]);
  expect(active.attachedTaskEnis).toEqual([taskEni]);
  expect(active.resources).toHaveLength(13);
  expect(active.resources).toEqual(expect.arrayContaining([
    expect.objectContaining({ logicalId: "FileSystem", id: ids.FileSystem, birth: { createdAt: created.toISOString() } }),
    expect.objectContaining({ logicalId: "MountB", id: ids.MountB, parentId: ids.FileSystem }),
    expect.objectContaining({ logicalId: "Route", id: ids.Route, parentId: ids.Listener }),
  ]));
  expect(active.resources.every((resource) => /^[a-f0-9]{64}$/u.test(resource.configuration ?? ""))).toBe(true);
  const next = fixture(newNonce, false);
  const stored = Object.fromEntries(active.resources.map((resource) => [resource.logicalId, resource]));
  const quiescent = await next.verify({ members: { ...next.members, ...stored } });
  expect(quiescent).toEqual({ ...active, targets: [], attachedTaskEnis: [] });

  live.responses.DescribeTargetHealth.TargetHealthDescriptions = [];
  live.responses.DescribeNetworkInterfaces.NetworkInterfaces.find((eni) => eni.NetworkInterfaceId === taskEni)!.Status = "available";
  const stillAttached = await live.verify();
  expect(stillAttached.targets).toEqual([]);
  expect(stillAttached.attachedTaskEnis).toEqual([taskEni]);
});

test("a task interface Fargate is reclaiming does not hold the drain but still has to prove its identity", async () => {
  const live = fixture(nonce, true);
  const task = () => live.responses.DescribeNetworkInterfaces.NetworkInterfaces.find((eni) => eni.NetworkInterfaceId === taskEni)!;
  task().Status = "available";
  (task().Attachment as AwsData).Status = "detached";
  expect(await live.verify()).toMatchObject({ attachedTaskEnis: [], reclaimingTaskEnis: [taskEni] });
  delete task().Attachment;
  task().Status = "in-use";
  expect(await live.verify()).toMatchObject({ attachedTaskEnis: [], reclaimingTaskEnis: [taskEni] });
  task().RequesterManaged = false;
  await expect(live.verify()).rejects.toMatchObject({ code: "EVE_AWS_DRIFT", message: expect.stringContaining("task network interface identity") });
  task().RequesterManaged = true;
  task().Description = "not an ECS attachment";
  await expect(live.verify()).rejects.toMatchObject({ code: "EVE_AWS_DRIFT", message: expect.stringContaining("task network interface identity") });
  task().Description = `${arn("ecs", "attachment/").replace(config.account, "999999999999")}00000000-0000-4000-8000-000000001234`;
  await expect(live.verify()).rejects.toMatchObject({ code: "EVE_AWS_DRIFT", message: expect.stringContaining("task network interface identity") });
  task().Description = `${arn("ecs", "attachment/")}00000000-0000-4000-8000-000000001234`;
  task().Attachment = { InstanceOwnerId: "783565325549", Status: "attached" };
  task().Status = "in-use";
  await expect(live.verify({ allowed: [] })).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: expect.stringContaining("not proved by an ECS task") });
  task().Attachment = "attached";
  await expect(live.verify()).rejects.toMatchObject({ code: "EVE_AWS_OWNERSHIP_UNPROVEN", message: expect.stringContaining("task network interface attachment") });
});

test("refuses wrong exact IDs even when a positive native row or a NotFound is returned", async () => {
  const setup = fixture();
  const wrongPolicy: AwsRead = (action, input) => action === "DescribeFileSystemPolicy"
    ? Promise.resolve({ ...setup.responses.DescribeFileSystemPolicy, FileSystemId: "fs-bbbbbbbb" })
    : setup.read(action, input);
  await expect(setup.verify({ read: wrongPolicy })).rejects.toEqual(unproved);
  const wrongNotFound: AwsRead = async (action, input) => {
    if (action === "DescribeFileSystemPolicy") {
      throw new AwsRequestFailure({ name: "PolicyNotFound", message: "fs-bbbbbbbb raw-remote-canary" });
    }
    return setup.read(action, input);
  };
  const error: unknown = await setup.verify({ read: wrongNotFound }).catch((cause: unknown) => cause);
  expect(error).toEqual(unproved);
  expect((error as Error).message).not.toContain("raw-remote-canary");
  await expect(setup.verify({ stack: { ...setup.stack, outputs: { ...setup.stack.outputs, TaskRoleArn: `${taskRoleArn}-foreign` } } }))
    .rejects.toEqual(unproved);
});

test.each([
  ["mount target page", "DescribeMountTargets", "Marker", "next-mount"],
  ["certificate page", "DescribeListenerCertificates", "Marker", "next-cert"],
])("refuses a partial %s rather than treating it as empty", async (_name, expectedAction, tokenKey, token) => {
  const setup = fixture();
  const partial: AwsRead = (action, input) => action === expectedAction && input[tokenKey] === token
    ? Promise.resolve({})
    : setup.read(action, input);
  await expect(setup.verify({ read: partial })).rejects.toEqual(unproved);
});

test("refuses omitted target health, a wrong parent, and duplicate evidence", async () => {
  const setup = fixture();
  for (const [expectedAction, reply] of [
    ["DescribeTargetHealth", {}],
    ["DescribeTargetHealth", { TargetHealthDescriptions: [], TargetGroupArn: elbArn("targetgroup/foreign/ffffffffffffffff") }],
    ["DescribeMountTargets", { MountTargets: [setup.responses.DescribeMountTargets.MountTargets[0]], NextMarker: "next-mount" }],
  ] as const) {
    await expect(setup.verify({
      read: (action, input) => action === expectedAction ? Promise.resolve(reply) : setup.read(action, input),
    })).rejects.toEqual(unproved);
  }
});

test("refuses an extra listener, listener rule, or certificate even on a later page", async () => {
  const setup = fixture();
  for (const [expectedAction, update] of [
    ["DescribeListeners", (page: AwsData) => ({
      ...page, Listeners: [...page.Listeners as AwsData[], {
        LoadBalancerArn: ids.Alb, ListenerArn: elbArn(`listener/${albPath}/7777777777777777`),
      }],
    })],
    ["DescribeRules", (page: AwsData) => ({
      ...page, Rules: [...page.Rules as AwsData[], {
        RuleArn: `${ids.Listener.replace(":listener/", ":listener-rule/")}/7777777777777777`, IsDefault: false,
      }],
    })],
    ["DescribeListenerCertificates", (page: AwsData) => ({
      ...page, Certificates: [...page.Certificates as AwsData[], { CertificateArn: `${config.certificateArn.slice(0, -1)}2`, IsDefault: false }],
    })],
  ] as const) {
    await expect(setup.verify({
      read: async (action, input) => {
        const page = await setup.read(action, input);
        return action === expectedAction && (action !== "DescribeListenerCertificates" || input.Marker !== undefined) ? update(page) : page;
      },
    })).rejects.toEqual(drifted);
  }
});

test("refuses a foreign reverse security group reference and a look-alike network interface", async () => {
  const setup = fixture();
  setup.responses.egress.SecurityGroups = [
    ...setup.responses.egress.SecurityGroups,
    {
      ...setup.responses.DescribeSecurityGroups.SecurityGroups[0]!,
      GroupId: "sg-ffffffff",
    },
  ];
  await expect(setup.verify()).rejects.toEqual(drifted);
  setup.responses.egress.SecurityGroups.pop();
  setup.responses.DescribeNetworkInterfaces.NetworkInterfaces.push({
    ...albEni("eni-ffaaaaaa", "10.0.1.12", config.subnets[0]), RequesterManaged: false,
  });
  await expect(setup.verify()).rejects.toEqual(drifted);
});

test("refuses an extra EFS access point and a mount target with the wrong security groups", async () => {
  const setup = fixture();
  const points = setup.responses.DescribeAccessPoints.AccessPoints;
  const foreign = "fsap-cccccccc";
  points.push({ ...points[0]!, AccessPointId: foreign, AccessPointArn: arn("elasticfilesystem", `access-point/${foreign}`) });
  await expect(setup.verify()).rejects.toEqual(drifted);
  points.pop();
  setup.responses.DescribeMountTargetSecurityGroups.SecurityGroups.push(ids.TaskSecurityGroup);
  await expect(setup.verify()).rejects.toEqual(drifted);
});

test("refuses an unproved backend and a target group associated with another load balancer", async () => {
  const setup = fixture(nonce, true);
  setup.responses.DescribeTargetHealth.TargetHealthDescriptions[0]!.Target.Id = "10.0.1.200";
  await expect(setup.verify()).rejects.toEqual(drifted);
  setup.responses.DescribeTargetHealth.TargetHealthDescriptions[0]!.Target.Id = taskIp;
  setup.responses.DescribeTargetGroups.TargetGroups[0]!.LoadBalancerArns.push(elbArn("loadbalancer/app/foreign/eeeeeeeeeeeeeeee"));
  await expect(setup.verify()).rejects.toEqual(drifted);
});

test("rejects native drift and replacement of a previously proved retained log group", async () => {
  const setup = fixture();
  const before = await setup.verify();
  const beforeById = Object.fromEntries(before.resources.map((resource) => [resource.logicalId, resource]));
  const members = { ...setup.members, ...beforeById };
  setup.responses.DescribeLogGroups.logGroups[0]!.creationTime++;
  await expect(setup.verify({ members })).rejects.toEqual(unproved);
  setup.responses.DescribeLogGroups.logGroups[0]!.creationTime--;
  setup.responses.DescribeTargetGroupAttributes.Attributes.find(({ Key }) => Key === "deregistration_delay.timeout_seconds")!.Value = "30";
  await expect(setup.verify({ members })).rejects.toEqual(drifted);
});

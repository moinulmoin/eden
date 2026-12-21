import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";

import { EVE_AWS_ENTRY_SOURCE } from "../dist/eve-aws-entry.js";
import { parseAwsConfig } from "../src/eve-aws-config.js";
import { AWS_REQUEST_ACTIONS } from "../src/eve-aws-sdk.js";
import { renderAwsStackPhase, type AwsStackInput } from "../src/eve-aws-template.js";

const config = {
  account: "123456789012",
  region: "us-east-1",
  vpc: "vpc-11223344",
  subnets: ["subnet-11223344", "subnet-55667788"],
  hostname: "eve.example.test",
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
const nonce = "22222222-2222-4222-8222-222222222222";
const input: AwsStackInput = {
  config: parseAwsConfig(JSON.stringify(config)),
  identity: {
    projectId: "a".repeat(64), instance: "11111111-1111-4111-8111-111111111111",
    environment: "preview", name: "example",
  },
  harnessTags: { runId: "55555555-5555-4555-8555-555555555555", expiresAt: "2026-12-03T12:00:00.000Z" },
};
const widest: AwsStackInput = {
  config: parseAwsConfig(JSON.stringify({
    profile: "p".repeat(128), account: "999999999999", region: "us-isof-south-1", vpc: `vpc-${"a".repeat(17)}`,
    subnets: [`subnet-${"b".repeat(17)}`, `subnet-${"c".repeat(17)}`], hostname: `${"d".repeat(63)}.${"e".repeat(62)}.f`,
    certificateArn: "arn:aws-iso-f:acm:us-isof-south-1:999999999999:certificate/11111111-2222-4333-8444-555555555555",
    dbSecurityGroup: `sg-${"1".repeat(17)}`,
  })),
  identity: {
    projectId: "a".repeat(64), instance: "11111111-1111-4111-8111-111111111111", environment: "production", name: "h".repeat(63),
  },
  harnessTags: { runId: "55555555-5555-4555-8555-555555555555", expiresAt: "9999-12-31T23:59:59.000Z" },
};
const shipped = {
  release: `aws-${nonce}`, imageDigest: `sha256:${"b".repeat(64)}`, secretVersion: "33333333-3333-4333-8333-333333333333",
  secretKeys: ["WORKFLOW_POSTGRES_URL"], entrySource: EVE_AWS_ENTRY_SOURCE,
};

test("keeps the rendered template inside the CloudFormation inline limit with the shipped entry and the widest inputs", () => {
  const foundation = renderAwsStackPhase(widest, { phase: "foundation", nonce });
  const candidate = renderAwsStackPhase(widest, { phase: "candidate", candidate: shipped });
  if (foundation.phase !== "foundation" || candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  const sizes = { foundation: Buffer.byteLength(JSON.stringify(foundation.template)), candidate: Buffer.byteLength(JSON.stringify(candidate.template)) };
  expect(sizes.candidate).toBeGreaterThan(sizes.foundation);
  expect(sizes.candidate, JSON.stringify(sizes)).toBeLessThanOrEqual(44_200);
  for (const bytes of Object.values(sizes)) expect(bytes, JSON.stringify(sizes)).toBeLessThanOrEqual(51_200);
});

test("retains the file system and the log group on delete and replacement", () => {
  for (const phase of [
    renderAwsStackPhase(input, { phase: "foundation", nonce }),
    renderAwsStackPhase(input, { phase: "candidate", candidate: shipped }),
  ]) {
    if (phase.phase === "quiesce" || phase.phase === "activate") throw new Error("Unexpected AWS stack phase");
    for (const id of ["FileSystem", "LogGroup"]) {
      expect(phase.template.Resources[id], `${phase.phase} ${id}`).toMatchObject({
        DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain",
      });
    }
    for (const id of ["AccessPoint", "MountA", "MountB"]) {
      const resource = phase.template.Resources[id];
      expect(resource).toBeDefined();
      expect(resource, `${phase.phase} ${id}`).not.toHaveProperty("DeletionPolicy");
      expect(resource, `${phase.phase} ${id}`).not.toHaveProperty("UpdateReplacePolicy");
    }
  }
});

test("the serving service gives a new task room to start before the load balancer's verdict may stop it", () => {
  // Live evidence (2026-12-21, EDEN-48): tasks that pass their first health checks then fail them mid-first-minute
  // while their own startup work runs were killed by the target group's verdict inside ~30 seconds and replaced —
  // the replacement cold-started the same way, and the loop repeated until one boot happened to stay healthy.
  // The grace period makes the verdict unable to stop a task for its first two minutes, and three unhealthy
  // answers — never two — declare a running task unhealthy.
  const candidate = renderAwsStackPhase(input, { phase: "candidate", candidate: shipped });
  if (candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  expect(candidate.template.Resources.Service).toMatchObject({
    Properties: { HealthCheckGracePeriodSeconds: 120 },
  });
  expect(candidate.template.Resources.TargetGroup).toMatchObject({
    Properties: { UnhealthyThresholdCount: 3, HealthyThresholdCount: 2, HealthCheckIntervalSeconds: 10 },
  });
});

test("the foundation carries the one static stack policy and the candidate carries none", () => {
  const foundation = renderAwsStackPhase(input, { phase: "foundation", nonce });
  const candidate = renderAwsStackPhase(input, { phase: "candidate", candidate: shipped });
  if (foundation.phase !== "foundation" || candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  expect(candidate).not.toHaveProperty("stackPolicy");
  const policy = foundation.stackPolicy as unknown as { Statement: { Effect: string; Action: string[]; Resource: string | string[] }[] };
  const [allow, deny] = policy.Statement;
  expect(policy.Statement).toHaveLength(2);
  expect(allow).toMatchObject({ Effect: "Allow", Action: ["Update:Modify", "Update:Replace", "Update:Delete"], Resource: "*" });
  expect(deny).toMatchObject({ Effect: "Deny", Action: ["Update:Replace", "Update:Delete"] });
  const known = new Set(Object.keys(foundation.template.Resources));
  const named = [deny!.Resource].flat().map((id) => id.replace("LogicalResourceId/", ""));
  expect([...named].sort()).toEqual(["AccessPoint", "Alb", "Cluster", "FileSystem", "LogGroup", "Repository", "RuntimeSecret", "TargetGroup"]);
  for (const id of named) expect(known, `the stack policy names ${id}`).toContain(id);
  for (const id of ["Service", "ServiceDefinition", "MigrationDefinition"]) {
    expect(named, `the stack policy leaves ${id} replaceable`).not.toContain(id);
  }
});

const operatorPolicyRoot = join(import.meta.dirname, "../../../docs/aws-policy");

test("the documented operator policy covers every AWS action Eden sends", async () => {
  const files = (await readdir(operatorPolicyRoot)).filter((name) => /^eden-deploy-\d+\.json$/u.test(name)).sort();
  expect(files.length).toBeGreaterThan(0);
  const statements = (await Promise.all(files.map((name) => readFile(join(operatorPolicyRoot, name), "utf8"))))
    .flatMap((text) => (JSON.parse(text) as { Statement: { Action: string[] }[] }).Statement);
  const allowed = new Set(statements.flatMap((statement) => statement.Action));
  for (const action of AWS_REQUEST_ACTIONS) expect(allowed, `${action} is sent by Eden`).toContain(action);
});

test("the documented operator policy covers every handler read of every resource kind the template renders", async () => {
  // CloudFormation's resource handlers run with the operator's credentials, and each stabilizes its resource
  // by reading it back. A cut that drops these reads rolls back every deployment: the table is the evidence
  // from the live runs, so removing an entry or the matching policy action fails here.
  const handlerReads: Readonly<Record<string, readonly string[]>> = {
    "AWS::EC2::SecurityGroup": ["ec2:DescribeSecurityGroupRules"],
    "AWS::EC2::SecurityGroupIngress": ["ec2:DescribeSecurityGroupRules"],
    "AWS::ECR::Repository": ["ecr:DescribeRepositories", "ecr:GetRepositoryPolicy", "ecr:GetLifecyclePolicy", "ecr:ListTagsForResource"],
    "AWS::ECS::Cluster": ["ecs:DescribeClusters"],
    "AWS::ECS::Service": ["ecs:DescribeServices", "ecs:DescribeServiceDeployments", "ecs:ListServiceDeployments"],
    "AWS::ECS::TaskDefinition": ["ecs:DescribeTaskDefinition"],
    "AWS::EFS::AccessPoint": ["elasticfilesystem:DescribeAccessPoints"],
    "AWS::EFS::FileSystem": ["elasticfilesystem:DescribeFileSystemPolicy"],
    "AWS::EFS::MountTarget": ["elasticfilesystem:DescribeMountTargets", "elasticfilesystem:DescribeMountTargetSecurityGroups"],
    "AWS::ElasticLoadBalancingV2::Listener": ["elasticloadbalancing:DescribeListeners"],
    "AWS::ElasticLoadBalancingV2::ListenerRule": ["elasticloadbalancing:DescribeRules"],
    "AWS::ElasticLoadBalancingV2::LoadBalancer": ["elasticloadbalancing:DescribeLoadBalancers", "elasticloadbalancing:DescribeLoadBalancerAttributes", "elasticloadbalancing:DescribeTags"],
    "AWS::ElasticLoadBalancingV2::TargetGroup": ["elasticloadbalancing:DescribeTargetGroups", "elasticloadbalancing:DescribeTargetGroupAttributes"],
    "AWS::IAM::Role": ["iam:GetRole", "iam:GetRolePolicy", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies"],
    "AWS::IAM::RolePolicy": ["iam:GetRole", "iam:GetRolePolicy", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies"],
    "AWS::Logs::LogGroup": ["logs:ListTagsForResource"],
    "AWS::SecretsManager::Secret": ["secretsmanager:DescribeSecret"],
  };
  const files = (await readdir(operatorPolicyRoot)).filter((name) => /^eden-deploy-\d+\.json$/u.test(name)).sort();
  const statements = (await Promise.all(files.map((name) => readFile(join(operatorPolicyRoot, name), "utf8"))))
    .flatMap((text) => (JSON.parse(text) as { Statement: { Action: string[] }[] }).Statement);
  const allowed = new Set(statements.flatMap((statement) => statement.Action));
  const types = new Set<string>();
  for (const phase of [
    renderAwsStackPhase(input, { phase: "foundation", nonce }),
    renderAwsStackPhase(input, { phase: "candidate", candidate: shipped }),
  ]) {
    if (phase.phase === "quiesce" || phase.phase === "activate") throw new Error("Unexpected AWS stack phase");
    for (const resource of Object.values(phase.template.Resources)) types.add((resource as { Type: string }).Type);
  }
  expect(types.size).toBeGreaterThan(0);
  for (const type of types) {
    const reads = handlerReads[type];
    expect(reads, `no handler-read entry for rendered resource kind ${type}`).toBeDefined();
    for (const action of reads) expect(allowed, `${type} stabilization read ${action}`).toContain(action);
  }
  for (const type of Object.keys(handlerReads)) expect(types, `${type} is in the table but the template renders no such resource`).toContain(type);
});

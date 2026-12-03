import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { parseAwsConfig, readAwsConfig } from "../src/eve-aws-config.js";
import { renderAwsDeployerPolicies, renderAwsServiceRoleBootstrap } from "../src/eve-aws-iam.js";
import { awsTemplateDigest, renderAwsStackPhase, type AwsStackInput } from "../src/eve-aws-template.js";

const config = {
  account: "123456789012",
  region: "us-east-1",
  vpc: "vpc-11223344",
  subnets: ["subnet-11223344", "subnet-55667788"],
  hostname: "eve.example.test",
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
const roleArn = "arn:aws:iam::123456789012:role/eden/provisioner";
const nonce = "22222222-2222-4222-8222-222222222222";
const hardened = {
  profile: "eden-sandbox",
  dbSecurityGroup: "sg-11223344",
  cfnRoleArn: roleArn,
};
const input: AwsStackInput = {
  config: parseAwsConfig(JSON.stringify({ ...config, dbSecurityGroup: hardened.dbSecurityGroup })),
  identity: {
    projectId: "a".repeat(64), instance: "11111111-1111-4111-8111-111111111111",
    environment: "preview", name: "example",
  },
  harnessTags: { runId: "55555555-5555-4555-8555-555555555555", expiresAt: "2026-12-03T12:00:00.000Z" },
};
const bounded = { ...input, config: parseAwsConfig(JSON.stringify({ ...config, ...hardened })) };
const release = {
  release: `aws-${nonce}`,
  imageDigest: `sha256:${"b".repeat(64)}`,
  secretVersion: "33333333-3333-4333-8333-333333333333",
  secretKeys: ["WORKFLOW_POSTGRES_URL", "EVE_AUTH_TOKEN"],
  entrySource: "process.exit(0)",
  connectivitySource: "process.exit(1)",
};

test("the nonsecret AWS file resolves from cwd and preserves explicit optional inputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "eden-aws-config-"));
  try {
    const details = { ...config, ...hardened };
    const path = join(root, "aws.json");
    await writeFile(path, JSON.stringify(details));
    await expect(readAwsConfig(root, "aws.json")).resolves.toEqual(details);
    expect(parseAwsConfig(JSON.stringify(config))).toEqual(config);
    await writeFile(path, Buffer.from([0xff]));
    await expect(readAwsConfig(root, path)).rejects.toMatchObject({
      code: "EVE_AWS_CONFIG_INVALID", remediation: expect.stringContaining("nonsecret AWS config and retry"),
    });
    await expect(readAwsConfig(root, "missing.json")).rejects.toMatchObject({ code: "EVE_AWS_CONFIG_INVALID" });
    await expect(readAwsConfig(root, ".")).rejects.toMatchObject({ code: "EVE_AWS_CONFIG_INVALID" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["array", "[]"],
  ["invalid JSON", "fixture-do-not-print"],
  ["unknown credential field", JSON.stringify({ ...config, fixture_do_not_print: "fixture-do-not-print" })],
  ["unknown AWS endpoint field", JSON.stringify({ ...config, endpoint: "https://fixture-do-not-print.invalid" })],
  ["duplicate decoded key", JSON.stringify(config).replace("{", '{"\\u0061ccount":"fixture-do-not-print",')],
  ["nested key hidden by a duplicate field", JSON.stringify(config).replace("{", '{"account":{"fixture-do-not-print":1,"fixture-do-not-print":2},')],
  ["numeric account", JSON.stringify({ ...config, account: 123456789012 })],
  ["empty profile", JSON.stringify({ ...config, profile: "" })],
  ["null option", JSON.stringify({ ...config, dbSecurityGroup: null })],
  ["invalid region", JSON.stringify({ ...config, region: "https://us-east-1" })],
  ["wrong VPC type", JSON.stringify({ ...config, vpc: "subnet-11223344" })],
  ["one subnet", JSON.stringify({ ...config, subnets: ["subnet-11223344"] })],
  ["same subnet twice", JSON.stringify({ ...config, subnets: ["subnet-11223344", "subnet-11223344"] })],
  ["invalid SG ID", JSON.stringify({ ...config, dbSecurityGroup: "sg-abc" })],
  ["IP hostname", JSON.stringify({ ...config, hostname: "127.0.0.1" })],
  ["wildcard hostname", JSON.stringify({ ...config, hostname: "*.example.test" })],
  ["uppercase hostname", JSON.stringify({ ...config, hostname: "EVE.example.test" })],
  ["port in hostname", JSON.stringify({ ...config, hostname: "eve.example.test:443" })],
  ["URI hostname", JSON.stringify({ ...config, hostname: "https://eve.example.test/path" })],
  ["trailing dot", JSON.stringify({ ...config, hostname: "eve.example.test." })],
  ["ALB rule hostname limit", JSON.stringify({ ...config, hostname: `${"a".repeat(63)}.${"b".repeat(63)}.test` })],
  ["nonletter final label", JSON.stringify({ ...config, hostname: "eve.example.xn--p1ai" })],
  ["malformed certificate ARN", JSON.stringify({ ...config, certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/not-an-id" })],
  ["role ARN wildcard", JSON.stringify({ ...config, cfnRoleArn: "arn:aws:iam::123456789012:role/*" })],
])("refuses %s with one safe config error and a next action", (_label, text) => {
  expect(() => parseAwsConfig(text)).toThrow(expect.objectContaining({
    code: "EVE_AWS_CONFIG_INVALID", source: "aws",
    message: expect.not.stringContaining("fixture-do-not-print"),
    remediation: expect.stringContaining("retry"),
  }));
});

test.each([
  { certificateArn: config.certificateArn.replace("123456789012", "321098765432") },
  { certificateArn: config.certificateArn.replace("us-east-1", "us-west-2") },
  { cfnRoleArn: roleArn.replace("123456789012", "321098765432") },
  { cfnRoleArn: roleArn.replace("arn:aws:", "arn:aws-cn:") },
])("refuses another ARN scope even if the syntax is valid", (fields) => {
  expect(() => parseAwsConfig(JSON.stringify({ ...config, ...fields }))).toThrow(expect.objectContaining({
    code: "EVE_AWS_SCOPE_MISMATCH", remediation: expect.stringContaining("account, region and role"),
  }));
});

test("renders stable, retained infrastructure and registers the candidate at zero", () => {
  const first = renderAwsStackPhase(input, { phase: "foundation", nonce });
  const candidate = renderAwsStackPhase(input, { phase: "candidate", candidate: release });
  if (first.phase !== "foundation" || candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  expect(first).toMatchSnapshot("foundation");
  const { Service, ServiceDefinition, ConnectivityDefinition, MigrationDefinition, ...base } = candidate.template.Resources;
  for (const definition of [ServiceDefinition, MigrationDefinition]) {
    expect(definition?.Properties).toMatchObject({ ContainerDefinitions: [{ LinuxParameters: { InitProcessEnabled: true } }] });
  }
  expect(ConnectivityDefinition?.Properties).toMatchObject({ ContainerDefinitions: [expect.not.objectContaining({ LinuxParameters: expect.anything() })] });
  expect(base).toEqual(first.template.Resources);
  expect(candidate.template.Parameters).toEqual(first.template.Parameters);
  expect({
    parameters: candidate.parameters, disableRollback: candidate.disableRollback,
    Service, ServiceDefinition, ConnectivityDefinition, MigrationDefinition, outputs: candidate.template.Outputs,
  }).toMatchSnapshot("candidate");
  expect(first.template.Resources.FileSystem).toMatchObject({ DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" });
  expect(first.template.Resources.LogGroup).toMatchObject({ DeletionPolicy: "Retain", Properties: { RetentionInDays: 7 } });
  expect(first.template.Resources.Service).toBeUndefined();
  expect(first.template.Resources.Alb?.Properties).toMatchObject({ Tags: expect.arrayContaining([{ Key: "dev.eden.operation", Value: { Ref: "OperationNonce" } }]) });
  expect(JSON.stringify(first.template.Resources.Repository)).not.toContain("OperationNonce");
  expect(JSON.stringify(candidate.template)).not.toMatch(/SecretString|GenerateSecretString|EnvironmentFiles|SensitiveValue/u);
  expect(awsTemplateDigest(first.template)).toBe(awsTemplateDigest({ ...first.template, Resources: Object.fromEntries(Object.entries(base).reverse()) }));
  expect(awsTemplateDigest(first.template)).not.toBe(awsTemplateDigest(candidate.template));
});

test("quiesce and activation use the committed template and cannot resend an older one", () => {
  expect(renderAwsStackPhase(input, { phase: "quiesce", nonce })).toMatchSnapshot("quiesce");
  expect(renderAwsStackPhase(input, { phase: "activate" })).toMatchSnapshot("activate");
});

test("only the harness can try 1 GiB, and only in the serving task", () => {
  const candidate = renderAwsStackPhase({ ...input, harnessMemoryMiB: 1024 }, { phase: "candidate", candidate: release });
  if (candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  expect(candidate.template.Resources.ServiceDefinition).toMatchObject({ Properties: { Memory: "1024" } });
  expect(candidate.template.Resources.MigrationDefinition).toMatchObject({ Properties: { Memory: "512" } });
  expect(() => renderAwsStackPhase({
    config: input.config, identity: input.identity, harnessMemoryMiB: 1024,
  }, { phase: "candidate", candidate: release })).toThrow(expect.objectContaining({ code: "EVE_AWS_CONFIG_INVALID" }));
});

test("renders no task with an unpinned image or secret, reserved env name, or oversized inline body", () => {
  for (const patch of [{ imageDigest: "latest" }, { secretVersion: "AWSCURRENT" }]) {
    expect(() => renderAwsStackPhase(input, { phase: "candidate", candidate: { ...release, ...patch } }))
      .toThrow(expect.objectContaining({ code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.any(String) }));
  }
  for (const key of ["AWS_ACCESS_KEY_ID", "ECS_CONTAINER_METADATA_URI_V4", "NODE_OPTIONS", "PATH", "EDEN_AWS_INTERNAL"]) {
    expect(() => renderAwsStackPhase(input, { phase: "candidate", candidate: { ...release, secretKeys: [...release.secretKeys, key] } }))
      .toThrow(expect.objectContaining({ code: "EVE_ENV_RESERVED_VARIABLE", remediation: expect.stringContaining("env file") }));
  }
  expect(() => renderAwsStackPhase(input, { phase: "candidate", candidate: { ...release, entrySource: "x".repeat(30_000) } }))
    .toThrow(expect.objectContaining({ code: "EVE_RUNTIME_INJECTION_INVALID", remediation: expect.stringContaining("retry") }));
});

const allowed = {
  acm: "DescribeCertificate",
  "application-autoscaling": "DescribeScalableTargets",
  cloudformation: "CreateStack UpdateStack DeleteStack DescribeStacks DescribeStackEvents ListStackResources GetTemplate",
  iam: "PassRole CreateRole DeleteRole GetRole PutRolePolicy GetRolePolicy DeleteRolePolicy ListRolePolicies ListAttachedRolePolicies ListInstanceProfilesForRole TagRole UntagRole CreateServiceLinkedRole",
  ecs: "RunTask TagResource ListTasks ListServices DescribeClusters DescribeTasks DescribeServices DescribeTaskDefinition CreateCluster DeleteCluster CreateService UpdateService DeleteService RegisterTaskDefinition DeregisterTaskDefinition ListTagsForResource UntagResource DescribeServiceDeployments ListServiceDeployments",
  ecr: "DescribeRepositories ListTagsForResource ListImages DescribeImages BatchGetImage GetDownloadUrlForLayer BatchCheckLayerAvailability InitiateLayerUpload UploadLayerPart CompleteLayerUpload PutImage BatchDeleteImage CreateRepository DeleteRepository TagResource UntagResource GetAuthorizationToken GetRepositoryPolicy GetLifecyclePolicy",
  secretsmanager: "PutSecretValue DescribeSecret ListSecretVersionIds CreateSecret DeleteSecret TagResource UntagResource GetSecretValue GetResourcePolicy",
  logs: "CreateLogGroup PutRetentionPolicy TagResource ListTagsForResource DescribeLogGroups CreateLogStream PutLogEvents TagLogGroup ListTagsLogGroup",
  ec2: "CreateSecurityGroup DeleteSecurityGroup AuthorizeSecurityGroupIngress RevokeSecurityGroupIngress AuthorizeSecurityGroupEgress RevokeSecurityGroupEgress CreateTags DeleteTags CreateNetworkInterface DeleteNetworkInterface DescribeVpcAttribute DescribeVpcs DescribeSubnets DescribeRouteTables DescribeInternetGateways DescribeAvailabilityZones DescribeSecurityGroups DescribeSecurityGroupRules DescribeNetworkInterfaces",
  elasticfilesystem: "CreateFileSystem PutFileSystemPolicy CreateAccessPoint DeleteAccessPoint CreateMountTarget DeleteMountTarget TagResource UntagResource DescribeFileSystems DescribeFileSystemPolicy DescribeAccessPoints DescribeMountTargets DescribeMountTargetSecurityGroups ListTagsForResource ClientMount ClientWrite ClientRootAccess",
  elasticloadbalancing: "CreateLoadBalancer DeleteLoadBalancer ModifyLoadBalancerAttributes CreateTargetGroup ModifyTargetGroupAttributes DeleteTargetGroup CreateListener ModifyListener DeleteListener CreateRule ModifyRule DeleteRule AddTags RemoveTags DescribeLoadBalancers DescribeLoadBalancerAttributes DescribeTargetGroups DescribeTargetGroupAttributes DescribeListeners DescribeListenerCertificates DescribeRules DescribeTags DescribeTargetHealth",
  sts: "AssumeRole",
};
const regionalOnly = {
  "application-autoscaling": "DescribeScalableTargets",
  ecs: "ListTasks ListServices DescribeTaskDefinition DeregisterTaskDefinition",
  ec2: "DescribeVpcs DescribeSubnets DescribeRouteTables DescribeInternetGateways DescribeAvailabilityZones DescribeSecurityGroups DescribeSecurityGroupRules DescribeNetworkInterfaces",
  ecr: "GetAuthorizationToken",
  logs: "DescribeLogGroups",
  elasticfilesystem: "CreateFileSystem",
  elasticloadbalancing: "DescribeLoadBalancers DescribeLoadBalancerAttributes DescribeTargetGroups DescribeTargetGroupAttributes DescribeListeners DescribeListenerCertificates DescribeRules DescribeTags DescribeTargetHealth",
};
const actionSet = (services: Record<string, string>) =>
  new Set(Object.entries(services).flatMap(([service, actions]) => actions.split(" ").map((action) => `${service}:${action}`)));

test("renders least-privilege caller documents, and moves provisioning into a bounded role", () => {
  const caller = renderAwsDeployerPolicies(input);
  const managed = renderAwsDeployerPolicies(bounded);
  const bootstrap = renderAwsServiceRoleBootstrap(bounded);
  expect({ caller, managed, bootstrap }).toMatchSnapshot();
  const grants = Object.values(bootstrap.Resources).filter((resource) => resource.Type === "AWS::IAM::ManagedPolicy").map((resource) =>
    (resource.Properties as { PolicyDocument: (typeof caller)[number] }).PolicyDocument,
  );
  expect(grants.length).toBeLessThanOrEqual(10);
  for (const doc of [...caller, ...managed, ...grants]) expect(JSON.stringify(doc).length).toBeLessThanOrEqual(6144);
  const provisioned = grants.flatMap((doc) => doc.Statement);
  const direct = managed.flatMap((doc) => doc.Statement);
  const flags = ["iam:CreateRole", "iam:PutRolePolicy", "ecs:RegisterTaskDefinition", "ecs:DeregisterTaskDefinition"];
  for (const action of flags) {
    expect(provisioned.some((statement) => statement.Action.includes(action))).toBe(true);
    expect(direct.some((statement) => statement.Action.includes(action))).toBe(false);
  }
  const foundation = renderAwsStackPhase(bounded, { phase: "foundation", nonce });
  if (foundation.phase !== "foundation") throw new Error("Unexpected AWS stack phase");
  expect(foundation.template.Resources.TaskRole).toMatchObject({
    Properties: { PermissionsBoundary: bootstrap.Outputs?.RequiredTaskBoundaryArn?.Value },
  });
  expect(foundation.template.Resources.ExecutionRole).toMatchObject({
    Properties: { PermissionsBoundary: bootstrap.Outputs?.RequiredExecutionBoundaryArn?.Value },
  });
  const launch = JSON.stringify(foundation.template);
  expect(launch).not.toContain("profile");
  expect(launch).not.toContain("eden-sandbox");
});

test("actions and unscoped exceptions match the accepted IAM plan", () => {
  const caller = renderAwsDeployerPolicies(input);
  const bootstrap = renderAwsServiceRoleBootstrap(bounded);
  const provisionerGrants = Object.values(bootstrap.Resources)
    .filter((resource) => resource.Type === "AWS::IAM::ManagedPolicy")
    .map((resource) => (resource.Properties as { PolicyDocument: (typeof caller)[number] }).PolicyDocument);
  const permitted = actionSet(allowed);
  const unavoidable = actionSet(regionalOnly);
  const foundation = renderAwsStackPhase(input, { phase: "foundation", nonce });
  if (foundation.phase !== "foundation") throw new Error("Unexpected AWS stack phase");
  for (const match of JSON.stringify(foundation.template.Resources).matchAll(/"(?:Action)":(\[[^\]]*\]|"[^"]*")/gu)) {
    const actions = JSON.parse(match[1]!) as string[] | string;
    for (const action of [actions].flat()) expect(permitted.has(action), action).toBe(true);
  }
  for (const doc of [...caller, ...renderAwsDeployerPolicies(bounded), ...provisionerGrants]) {
    for (const statement of doc.Statement) {
      for (const action of statement.Action) {
        expect(permitted.has(action), action).toBe(true);
        expect(action).not.toMatch(/[*?]/u);
        for (const scope of [statement.Resource].flat()) {
          if (scope === "*") {
            expect(unavoidable.has(action), action).toBe(true);
            expect(statement.Condition?.StringEquals?.["aws:RequestedRegion"]).toBe(config.region);
          } else {
            expect(scope).toMatch(/^arn:aws:[a-z0-9-]+:(?:us-east-1)?:123456789012:/u);
          }
        }
        if ([
          "elasticfilesystem:PutFileSystemPolicy", "elasticfilesystem:CreateMountTarget", "elasticfilesystem:DeleteMountTarget",
          "elasticfilesystem:DeleteAccessPoint", "ec2:DeleteSecurityGroup", "ec2:AuthorizeSecurityGroupIngress",
        ].includes(action)) {
          expect(statement.Condition?.StringEquals?.["aws:ResourceTag/dev.eden.name"]).toBe(input.identity.name);
        }
      }
    }
  }
  const callerDeregister = caller.flatMap((doc) => doc.Statement).find((statement) => statement.Action.includes("ecs:DeregisterTaskDefinition"));
  expect(callerDeregister?.Condition?.["ForAnyValue:StringEquals"]?.["aws:CalledVia"]).toBe("cloudformation.amazonaws.com");
  const boundedDeregister = provisionerGrants.flatMap((doc) => doc.Statement).find((statement) => statement.Action.includes("ecs:DeregisterTaskDefinition"));
  expect(boundedDeregister?.Condition).toEqual({ StringEquals: { "aws:RequestedRegion": config.region } });
  expect(bootstrap.Resources.ProvisionerRole?.Properties).toMatchObject({
    AssumeRolePolicyDocument: { Statement: [{ Principal: { Service: "cloudformation.amazonaws.com" }, Condition: {
      StringEquals: { "aws:SourceAccount": config.account },
      ArnLike: { "aws:SourceArn": expect.stringMatching(/^arn:aws:cloudformation:us-east-1:123456789012:stack\/eden-[a-f0-9]{24}\/\*$/u) },
    } }] },
  });
});

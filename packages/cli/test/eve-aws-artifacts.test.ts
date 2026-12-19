import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { EVE_AWS_CONNECTIVITY_SOURCE } from "../dist/eve-aws-connectivity.js";
import { EVE_AWS_ENTRY_SOURCE } from "../dist/eve-aws-entry.js";
import { parseAwsConfig, readAwsConfig } from "../src/eve-aws-config.js";
import { awsResourceNames } from "../src/eve-aws-contract.js";
import { renderAwsDeployerPolicies, renderAwsServiceRoleBootstrap, type AwsIamStatement } from "../src/eve-aws-iam.js";
import { AWS_REQUEST_ACTIONS } from "../src/eve-aws-sdk.js";
import { awsProtectedLogicalIds, awsStackProtection, awsTemplateDigest, renderAwsStackPhase, type AwsStackInput } from "../src/eve-aws-template.js";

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
const names = awsResourceNames(input.identity);
const regionalArn = (service: string, resource: string) => `arn:aws:${service}:${config.region}:${config.account}:${resource}`;
const boundaryArn = (role: string) => `arn:aws:iam::${config.account}:policy/eden/${names.stack}-${role}-boundary`;
const ref = (logicalId: string) => ({ Ref: logicalId });
const arnOf = (logicalId: string) => ({ "Fn::GetAtt": [logicalId, "Arn"] });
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
  const protectedIds = (policy: { Statement: { Resource: string | string[] }[] }) => policy.Statement.flatMap((statement) => statement.Resource)
    .filter((id): id is string => id.startsWith("LogicalResourceId/")).map((id) => id.slice("LogicalResourceId/".length)).sort();
  for (const change of [first, candidate]) {
    const known = Object.keys(change.template.Resources);
    for (const id of protectedIds(change.stackPolicy)) expect(known, `${change.phase} stack policy names only its own template's logical ids`).toContain(id);
    for (const id of ["ServiceDefinition", "ConnectivityDefinition", "MigrationDefinition"]) {
      expect(protectedIds(change.stackPolicy), `${change.phase} leaves task definitions replaceable`).not.toContain(id);
    }
  }
  expect(protectedIds(first.stackPolicy)).toEqual(Object.keys(first.template.Resources).sort());
  expect(protectedIds(candidate.stackPolicy)).toEqual(Object.keys(candidate.template.Resources).filter((id) => !/Definition$/.test(id)).sort());
  expect(protectedIds(first.stackPolicy)).not.toContain("Service");
  expect(protectedIds(candidate.stackPolicy)).toContain("Service");
  expect(candidate.stackPolicy).toEqual(awsStackProtection(awsProtectedLogicalIds(candidate.template)));
  expect([...awsProtectedLogicalIds(first.template)].sort()).toEqual(protectedIds(first.stackPolicy));
  expect([...awsProtectedLogicalIds(candidate.template)].sort()).toEqual(protectedIds(candidate.stackPolicy));
  expect(first).toMatchSnapshot("foundation");
  const { Service, ServiceDefinition, ConnectivityDefinition, MigrationDefinition, ...base } = candidate.template.Resources;
  for (const definition of [ServiceDefinition, MigrationDefinition]) {
    expect(definition?.Properties).toMatchObject({ ContainerDefinitions: [{ LinuxParameters: { InitProcessEnabled: true } }] });
  }
  expect(ConnectivityDefinition?.Properties).toMatchObject({ ContainerDefinitions: [expect.not.objectContaining({ LinuxParameters: expect.anything() })] });
  expect(base).toEqual(first.template.Resources);
  expect(candidate.template.Parameters).toEqual(first.template.Parameters);
  expect({
    parameters: candidate.parameters, mappings: candidate.template.Mappings,
    Service, ServiceDefinition, ConnectivityDefinition, MigrationDefinition, outputs: candidate.template.Outputs,
    stackPolicy: candidate.stackPolicy,
  }).toMatchSnapshot("candidate");
  expect(first.template.Resources.FileSystem).toMatchObject({ DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" });
  expect(first.template.Resources.LogGroup).toMatchObject({
    DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain", Properties: { RetentionInDays: 7 },
  });
  for (const id of ["AccessPoint", "MountA", "MountB"]) {
    const resource = first.template.Resources[id];
    expect(resource).toBeDefined();
    expect(resource).not.toHaveProperty("DeletionPolicy");
    expect(resource).not.toHaveProperty("UpdateReplacePolicy");
  }
  expect(first.template.Resources.Service).toBeUndefined();
  expect(first.template.Resources.Alb?.Properties).toMatchObject({ Tags: expect.arrayContaining([{ Key: "dev.eden.operation", Value: { Ref: "OperationNonce" } }]) });
  expect(JSON.stringify(first.template.Resources.Repository)).not.toContain("OperationNonce");
  expect(JSON.stringify(candidate.template)).not.toMatch(/SecretString|GenerateSecretString|EnvironmentFiles|SensitiveValue/u);
  expect(awsTemplateDigest(first.template)).toBe(awsTemplateDigest({ ...first.template, Resources: Object.fromEntries(Object.entries(base).reverse()) }));
  expect(awsTemplateDigest(first.template)).not.toBe(awsTemplateDigest(candidate.template));
});

const entryMapping = ["node", "--input-type=commonjs", "-e", { "Fn::FindInMap": ["EdenEntry", "Source", "Value"] }, "--"];
const widest: AwsStackInput = {
  config: parseAwsConfig(JSON.stringify({
    profile: "p".repeat(128), account: "999999999999", region: "us-isof-south-1", vpc: `vpc-${"a".repeat(17)}`,
    subnets: [`subnet-${"b".repeat(17)}`, `subnet-${"c".repeat(17)}`], hostname: `${"d".repeat(63)}.${"e".repeat(62)}.f`,
    certificateArn: "arn:aws-iso-f:acm:us-isof-south-1:999999999999:certificate/11111111-2222-4333-8444-555555555555",
    dbSecurityGroup: `sg-${"1".repeat(17)}`,
    cfnRoleArn: `arn:aws-iso-f:iam::999999999999:role/${`${"g".repeat(63)}/`.repeat(7)}${"g".repeat(62)}/${"g".repeat(64)}`,
  })),
  identity: {
    projectId: "a".repeat(64), instance: "11111111-1111-4111-8111-111111111111", environment: "production", name: "h".repeat(63),
  },
};
const largest: AwsStackInput = {
  ...widest, harnessTags: { runId: "55555555-5555-4555-8555-555555555555", expiresAt: "9999-12-31T23:59:59.000Z" },
};
const shipped = {
  release: `aws-${nonce}`, imageDigest: `sha256:${"b".repeat(64)}`, secretVersion: "33333333-3333-4333-8333-333333333333",
  secretKeys: ["WORKFLOW_POSTGRES_URL"], entrySource: EVE_AWS_ENTRY_SOURCE, connectivitySource: EVE_AWS_CONNECTIVITY_SOURCE,
};

test("keeps every stack phase inside the CloudFormation inline limit with the shipped entry and the largest inputs", () => {
  const foundation = renderAwsStackPhase(largest, { phase: "foundation", nonce });
  const candidate = renderAwsStackPhase(largest, { phase: "candidate", candidate: shipped });
  if (foundation.phase !== "foundation" || candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  const body = JSON.stringify(candidate.template);
  const sizes = { foundation: Buffer.byteLength(JSON.stringify(foundation.template)), candidate: Buffer.byteLength(body) };
  expect(sizes.candidate).toBeGreaterThan(sizes.foundation);
  expect(sizes.candidate, JSON.stringify(sizes)).toBeLessThanOrEqual(44_200);
  for (const bytes of Object.values(sizes)) expect(bytes, JSON.stringify(sizes)).toBeLessThanOrEqual(51_200);
  expect(body.split(JSON.stringify(EVE_AWS_ENTRY_SOURCE))).toHaveLength(2);
  expect(candidate.template.Mappings).toEqual({ EdenEntry: { Source: { Value: EVE_AWS_ENTRY_SOURCE } } });
  for (const id of ["ServiceDefinition", "MigrationDefinition"]) {
    expect(candidate.template.Resources[id]).toHaveProperty("Properties.ContainerDefinitions.0.EntryPoint", entryMapping);
  }
  expect(candidate.template.Resources.ConnectivityDefinition).toHaveProperty("Properties.ContainerDefinitions.0.EntryPoint",
    ["node", "--input-type=commonjs", "-e", EVE_AWS_CONNECTIVITY_SOURCE, "--"]);
  expect(foundation.template.Mappings).toBeUndefined();
  for (const change of [renderAwsStackPhase(largest, { phase: "quiesce", nonce }), renderAwsStackPhase(largest, { phase: "activate" })]) {
    expect(change).toHaveProperty("usePreviousTemplate", true);
    expect(change).not.toHaveProperty("template");
    expect(Buffer.byteLength(JSON.stringify(change))).toBeLessThanOrEqual(51_200);
  }
});

test("leaves room beside the shipped entry and the widest inputs for 48 runtime variables of 32 characters", () => {
  const keys = Array.from({ length: 48 }, (_, index) => `V${index.toString(36).toUpperCase().padStart(4, "0")}${"X".repeat(27)}`);
  const candidate = renderAwsStackPhase(widest, {
    phase: "candidate", candidate: { ...shipped, secretKeys: ["WORKFLOW_POSTGRES_URL", ...keys] },
  });
  if (candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  expect(Buffer.byteLength(JSON.stringify(candidate.template))).toBeLessThanOrEqual(51_200);
});

test("admits only public HTTPS, ALB-to-task HTTP and task-to-EFS NFS", () => {
  const foundation = renderAwsStackPhase(input, { phase: "foundation", nonce });
  if (foundation.phase !== "foundation") throw new Error("Unexpected AWS stack phase");
  const { Resources } = foundation.template;
  const ofType = (type: string) => Object.entries(Resources).filter(([, resource]) => resource.Type === type);
  expect(ofType("AWS::EC2::SecurityGroup").map(([id]) => id).sort()).toEqual(["AlbSecurityGroup", "EfsSecurityGroup", "TaskSecurityGroup"]);
  expect(Resources.AlbSecurityGroup).toHaveProperty("Properties.SecurityGroupIngress", [
    { IpProtocol: "tcp", FromPort: 443, ToPort: 443, CidrIp: "0.0.0.0/0" },
  ]);
  expect(Resources.AlbSecurityGroup).toHaveProperty("Properties.SecurityGroupEgress", [
    { IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, DestinationSecurityGroupId: ref("TaskSecurityGroup") },
  ]);
  expect(Resources.TaskSecurityGroup).not.toHaveProperty("Properties.SecurityGroupIngress");
  expect(ofType("AWS::EC2::SecurityGroupIngress").map(([, resource]) => resource.Properties)).toEqual([{
    GroupId: ref("TaskSecurityGroup"), IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, SourceSecurityGroupId: ref("AlbSecurityGroup"),
  }]);
  expect(Resources.EfsSecurityGroup).toHaveProperty("Properties.SecurityGroupIngress", [
    { IpProtocol: "tcp", FromPort: 2049, ToPort: 2049, SourceSecurityGroupId: ref("TaskSecurityGroup") },
  ]);
  expect(Resources.EfsSecurityGroup).toHaveProperty("Properties.SecurityGroupEgress", [
    { IpProtocol: "icmp", FromPort: 252, ToPort: 86, CidrIp: "255.255.255.255/32" },
  ]);
  expect(ofType("AWS::ElasticLoadBalancingV2::Listener").map(([, resource]) => resource.Properties)).toEqual([{
    LoadBalancerArn: ref("Alb"), Port: 443, Protocol: "HTTPS",
    Certificates: [{ CertificateArn: config.certificateArn }], SslPolicy: "ELBSecurityPolicy-TLS13-1-2-2021-06",
    DefaultActions: [{ Type: "fixed-response", FixedResponseConfig: { StatusCode: "404", ContentType: "text/plain" } }],
  }]);
  expect(ofType("AWS::ElasticLoadBalancingV2::ListenerRule").map(([, resource]) => resource.Properties)).toEqual([{
    ListenerArn: ref("Listener"), Priority: 1,
    Conditions: [
      { Field: "host-header", HostHeaderConfig: { Values: [config.hostname] } },
      { Field: "path-pattern", PathPatternConfig: { Values: ["/eve/v1/*"] } },
    ],
    Actions: [{ Type: "forward", TargetGroupArn: ref("TargetGroup") }],
  }]);
});

test.each([["default", input], ["bounded", bounded]] as const)("%s ECS roles trust only the regional ECS service and get the target grants", (_mode, stackInput) => {
  const foundation = renderAwsStackPhase(stackInput, { phase: "foundation", nonce });
  if (foundation.phase !== "foundation") throw new Error("Unexpected AWS stack phase");
  const { ExecutionRole, TaskRole, FileSystem, TaskMountPolicy } = foundation.template.Resources;
  const roleTrust = {
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "ecs-tasks.amazonaws.com" },
      Condition: {
        StringEquals: { "aws:SourceAccount": config.account },
        ArnLike: { "aws:SourceArn": regionalArn("ecs", "*") },
      },
    }],
  };
  for (const [role, boundary] of [[ExecutionRole, "execution"], [TaskRole, "task"]] as const) {
    expect(role).toHaveProperty("Properties.AssumeRolePolicyDocument", roleTrust);
    expect(role).not.toHaveProperty("Properties.ManagedPolicyArns");
    if (stackInput.config.cfnRoleArn === undefined) expect(role).not.toHaveProperty("Properties.PermissionsBoundary");
    else expect(role).toHaveProperty("Properties.PermissionsBoundary", boundaryArn(boundary));
  }
  expect(ExecutionRole).toHaveProperty("Properties.Policies", [{
    PolicyName: "eden-execution",
    PolicyDocument: {
      Version: "2012-10-17",
      Statement: [
        { Effect: "Allow", Action: ["ecr:GetAuthorizationToken"], Resource: "*", Condition: { StringEquals: { "aws:RequestedRegion": config.region } } },
        { Effect: "Allow", Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"], Resource: arnOf("Repository") },
        { Effect: "Allow", Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: regionalArn("logs", `log-group:${names.logGroup}:log-stream:*`) },
        { Effect: "Allow", Action: ["secretsmanager:GetSecretValue"], Resource: ref("RuntimeSecret") },
      ],
    },
  }]);
  expect(TaskRole).not.toHaveProperty("Properties.Policies");
  expect(TaskMountPolicy).toHaveProperty("Properties", {
    PolicyName: "eden-sessions",
    RoleName: ref("TaskRole"),
    PolicyDocument: {
      Version: "2012-10-17",
      Statement: [{
        Effect: "Allow", Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource: arnOf("FileSystem"),
        Condition: {
          StringEquals: { "elasticfilesystem:AccessPointArn": arnOf("AccessPoint") },
          Bool: { "elasticfilesystem:AccessedViaMountTarget": "true" },
        },
      }],
    },
  });
  expect(FileSystem).toHaveProperty("Properties.Encrypted", true);
  expect(FileSystem).toHaveProperty("Properties.FileSystemPolicy", {
    Version: "2012-10-17",
    Statement: [
      { Effect: "Deny", Principal: "*", Action: ["elasticfilesystem:ClientRootAccess"], Resource: "*" },
      {
        Effect: "Deny", Principal: "*", Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource: "*",
        Condition: { Bool: { "aws:SecureTransport": "false" } },
      },
      {
        Effect: "Deny", Principal: "*", Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource: "*",
        Condition: { ArnNotEquals: { "aws:PrincipalArn": arnOf("TaskRole") } },
      },
    ],
  });
});

test("gives each task only its versioned ECS secret references", () => {
  const candidate = renderAwsStackPhase(input, { phase: "candidate", candidate: release });
  if (candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  const { Resources } = candidate.template;
  for (const [id, keys] of [
    ["ServiceDefinition", ["EVE_AUTH_TOKEN", "WORKFLOW_POSTGRES_URL"]],
    ["ConnectivityDefinition", ["WORKFLOW_POSTGRES_URL"]],
    ["MigrationDefinition", ["WORKFLOW_POSTGRES_URL"]],
  ] as const) {
    const definition = Resources[id];
    expect(definition).toHaveProperty("Properties.ExecutionRoleArn", arnOf("ExecutionRole"));
    expect(definition).toHaveProperty("Properties.ContainerDefinitions", [expect.objectContaining({
      Secrets: keys.map((key) => ({
        Name: key, ValueFrom: { "Fn::Join": ["", [ref("RuntimeSecret"), `:${key}::${release.secretVersion}`]] },
      })),
    })]);
    expect(definition).not.toHaveProperty("Properties.ContainerDefinitions.0.Environment");
    expect(definition).not.toHaveProperty("Properties.ContainerDefinitions.0.EnvironmentFiles");
    if (id === "ServiceDefinition") {
      expect(definition).toHaveProperty("Properties.TaskRoleArn", arnOf("TaskRole"));
      expect(definition).toHaveProperty("Properties.Volumes", [{
        Name: "sessions",
        EFSVolumeConfiguration: {
          FilesystemId: ref("FileSystem"), TransitEncryption: "ENABLED",
          AuthorizationConfig: { AccessPointId: ref("AccessPoint"), IAM: "ENABLED" },
        },
      }]);
    } else {
      expect(definition).not.toHaveProperty("Properties.TaskRoleArn");
      expect(definition).not.toHaveProperty("Properties.Volumes");
    }
  }
});

test("quiesce and activation use the committed template and cannot resend an older one", () => {
  expect(renderAwsStackPhase(input, { phase: "quiesce", nonce })).toMatchSnapshot("quiesce");
  expect(renderAwsStackPhase(input, { phase: "activate" })).toMatchSnapshot("activate");
});

test("the serving task runs 0.25 vCPU with 1 GiB and the jobs 0.25 vCPU with 512 MiB", () => {
  const candidate = renderAwsStackPhase(input, { phase: "candidate", candidate: release });
  if (candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  expect(candidate.template.Resources.ServiceDefinition).toMatchObject({ Properties: { Cpu: "256", Memory: "1024" } });
  for (const job of ["MigrationDefinition", "ConnectivityDefinition"] as const) {
    expect(candidate.template.Resources[job]).toMatchObject({ Properties: { Cpu: "256", Memory: "512" } });
  }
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

type GrantAudience = "shared" | "caller" | "provision" | "boundedCaller";
type GrantScope = { service: string; resource: string | readonly string[] } & Partial<Record<GrantAudience, string>>;

const iamRole = (name: string) => `arn:aws:iam::${config.account}:role/${name}`;
const taskRoles = [iamRole(names.executionRole), iamRole(names.taskRole)];
const stackArn = regionalArn("cloudformation", `stack/${names.stack}/*`);
const clusterArn = regionalArn("ecs", `cluster/${names.cluster}`);
const jobDefinitions = [names.connectivityFamily, names.migrationFamily].map((name) => regionalArn("ecs", `task-definition/${name}:*`));
const logGroupArn = regionalArn("logs", `log-group:${names.logGroup}`);
const vpcArn = regionalArn("ec2", `vpc/${config.vpc}`);
const subnetArns = config.subnets.map((id) => regionalArn("ec2", `subnet/${id}`));
const securityGroupTypeArn = regionalArn("ec2", "security-group/*");
const networkInterfaceTypeArn = regionalArn("ec2", "network-interface/*");
const fileSystemTypeArn = regionalArn("elasticfilesystem", "file-system/*");
const accessPointTypeArn = regionalArn("elasticfilesystem", "access-point/*");

const scopedGrants: readonly GrantScope[] = [
  { service: "cloudformation", resource: stackArn, caller: "CreateStack UpdateStack DeleteStack DescribeStacks DescribeStackEvents ListStackResources GetTemplate GetStackPolicy" },
  {
    service: "iam", resource: taskRoles,
    shared: "PassRole GetRole GetRolePolicy ListRolePolicies ListAttachedRolePolicies ListInstanceProfilesForRole",
    provision: "CreateRole PutRolePolicy DeleteRole DeleteRolePolicy TagRole UntagRole",
  },
  {
    service: "iam", provision: "CreateServiceLinkedRole", resource: [
      iamRole("aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS"),
      iamRole("aws-service-role/elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing"),
    ],
  },
  { service: "iam", resource: roleArn, boundedCaller: "PassRole GetRole" },
  {
    service: "ecs", resource: clusterArn, shared: "DescribeClusters ListTagsForResource",
    provision: "CreateCluster DeleteCluster TagResource UntagResource",
  },
  {
    service: "ecs", resource: regionalArn("ecs", `service/${names.cluster}/${names.service}`),
    shared: "DescribeServices ListTagsForResource", caller: "DescribeServiceDeployments ListServiceDeployments",
    provision: "CreateService UpdateService DeleteService TagResource UntagResource",
  },
  {
    service: "ecs", resource: regionalArn("ecs", `task/${names.cluster}/*`),
    shared: "DescribeTasks ListTagsForResource", caller: "TagResource",
  },
  {
    service: "ecs", resource: regionalArn("ecs", `service-deployment/${names.cluster}/${names.service}/*`),
    caller: "DescribeServiceDeployments",
  },
  { service: "ecs", resource: jobDefinitions, caller: "RunTask" },
  {
    service: "ecs", resource: [...jobDefinitions, regionalArn("ecs", `task-definition/${names.serviceFamily}:*`)],
    shared: "ListTagsForResource", provision: "RegisterTaskDefinition TagResource UntagResource",
  },
  {
    service: "ecr", resource: regionalArn("ecr", `repository/${names.repository}`),
    shared: "DescribeRepositories ListTagsForResource GetRepositoryPolicy GetLifecyclePolicy",
    caller: "ListImages DescribeImages BatchGetImage BatchCheckLayerAvailability InitiateLayerUpload UploadLayerPart CompleteLayerUpload PutImage BatchDeleteImage",
    provision: "CreateRepository DeleteRepository TagResource UntagResource",
  },
  {
    service: "secretsmanager", resource: regionalArn("secretsmanager", `secret:${names.secret}-??????`),
    shared: "DescribeSecret GetResourcePolicy", caller: "ListSecretVersionIds PutSecretValue",
    provision: "CreateSecret DeleteSecret TagResource UntagResource",
  },
  { service: "logs", resource: logGroupArn, shared: "ListTagsForResource", provision: "TagResource" },
  { service: "logs", resource: `${logGroupArn}:*`, shared: "ListTagsLogGroup", provision: "CreateLogGroup TagLogGroup PutRetentionPolicy" },
  { service: "ec2", resource: vpcArn, shared: "DescribeVpcAttribute", provision: "CreateSecurityGroup" },
  { service: "ec2", resource: subnetArns, provision: "CreateNetworkInterface" },
  {
    service: "elasticloadbalancing", resource: regionalArn("elasticloadbalancing", `loadbalancer/app/${names.loadBalancer}/*`),
    provision: "CreateLoadBalancer DeleteLoadBalancer ModifyLoadBalancerAttributes CreateListener AddTags RemoveTags",
  },
  {
    service: "elasticloadbalancing", resource: regionalArn("elasticloadbalancing", `listener/app/${names.loadBalancer}/*/*`),
    provision: "ModifyListener DeleteListener CreateRule AddTags RemoveTags",
  },
  {
    service: "elasticloadbalancing", resource: regionalArn("elasticloadbalancing", `listener-rule/app/${names.loadBalancer}/*/*/*`),
    provision: "ModifyRule DeleteRule AddTags RemoveTags",
  },
  {
    service: "elasticloadbalancing", resource: regionalArn("elasticloadbalancing", `targetgroup/${names.targetGroup}/*`),
    provision: "CreateTargetGroup ModifyTargetGroupAttributes DeleteTargetGroup AddTags RemoveTags",
  },
  { service: "acm", resource: config.certificateArn, caller: "DescribeCertificate" },
];

const accountTypeGrants: readonly GrantScope[] = [
  {
    service: "ec2", resource: securityGroupTypeArn,
    provision: "CreateSecurityGroup DeleteSecurityGroup AuthorizeSecurityGroupIngress RevokeSecurityGroupIngress AuthorizeSecurityGroupEgress RevokeSecurityGroupEgress CreateTags DeleteTags CreateNetworkInterface",
  },
  { service: "ec2", resource: networkInterfaceTypeArn, provision: "CreateNetworkInterface DeleteNetworkInterface" },
  {
    service: "elasticfilesystem", resource: fileSystemTypeArn,
    shared: "DescribeFileSystems DescribeFileSystemPolicy DescribeMountTargets DescribeMountTargetSecurityGroups DescribeAccessPoints ListTagsForResource",
    provision: "CreateAccessPoint PutFileSystemPolicy CreateMountTarget DeleteMountTarget TagResource UntagResource",
  },
  {
    service: "elasticfilesystem", resource: accessPointTypeArn,
    shared: "DescribeAccessPoints ListTagsForResource", provision: "DeleteAccessPoint TagResource UntagResource",
  },
];

const regionWideGrants: readonly GrantScope[] = [
  { service: "application-autoscaling", resource: "*", caller: "DescribeScalableTargets" },
  {
    service: "ecs", resource: "*", shared: "DescribeTaskDefinition", caller: "ListServices ListTasks ListTaskDefinitions",
    provision: "DeregisterTaskDefinition",
  },
  {
    service: "ec2", resource: "*",
    shared: "DescribeVpcs DescribeSubnets DescribeAvailabilityZones DescribeRouteTables DescribeInternetGateways DescribeSecurityGroups DescribeSecurityGroupRules DescribeNetworkInterfaces",
    caller: "DescribeSecurityGroupReferences DescribeVpcBlockPublicAccessOptions DescribeVpcBlockPublicAccessExclusions",
  },
  { service: "secretsmanager", resource: "*", caller: "ListSecrets" },
  { service: "logs", resource: "*", shared: "DescribeLogGroups" },
  { service: "elasticfilesystem", resource: "*", provision: "CreateFileSystem" },
  {
    service: "elasticloadbalancing", resource: "*",
    shared: "DescribeLoadBalancers DescribeLoadBalancerAttributes DescribeTargetGroups DescribeTargetGroupAttributes DescribeListeners DescribeListenerCertificates DescribeRules DescribeTags DescribeTargetHealth",
  },
];

const bootstrapGrants = (bootstrap: ReturnType<typeof renderAwsServiceRoleBootstrap>) => Object.values(bootstrap.Resources)
  .filter((resource) => resource.Type === "AWS::IAM::ManagedPolicy")
  .map((resource) => (resource.Properties as { PolicyDocument: ReturnType<typeof renderAwsDeployerPolicies>[number] }).PolicyDocument);

test("renders scoped caller documents and moves provisioning into a bounded role", () => {
  const caller = renderAwsDeployerPolicies(input);
  const managed = renderAwsDeployerPolicies(bounded);
  const bootstrap = renderAwsServiceRoleBootstrap(bounded);
  expect({ caller, managed, bootstrap }).toMatchSnapshot();
  const grants = bootstrapGrants(bootstrap);
  expect(grants.length).toBeLessThanOrEqual(10);
  for (const doc of [...caller, ...managed, ...grants]) expect(JSON.stringify(doc).length).toBeLessThanOrEqual(6144);
  expect(bootstrap.Resources.ProvisionerRole).toHaveProperty("Properties.PermissionsBoundary", boundaryArn("cfn"));
  expect(bootstrap.Resources.ProvisionerRole).toHaveProperty("Properties.AssumeRolePolicyDocument", {
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "cloudformation.amazonaws.com" },
      Condition: {
        StringEquals: { "aws:SourceAccount": config.account },
        ArnLike: { "aws:SourceArn": stackArn },
      },
    }],
  });
  expect(bootstrap.Outputs).toMatchObject({
    RequiredTaskBoundaryArn: { Value: boundaryArn("task") },
    RequiredExecutionBoundaryArn: { Value: boundaryArn("execution") },
  });
  const foundation = renderAwsStackPhase(bounded, { phase: "foundation", nonce });
  if (foundation.phase !== "foundation") throw new Error("Unexpected AWS stack phase");
  const launch = JSON.stringify(foundation.template);
  expect(launch).not.toContain("profile");
  expect(launch).not.toContain("eden-sandbox");
});

const tagConditions = (kind: "Request" | "Resource") => ({
  [`aws:${kind}Tag/dev.eden.project`]: input.identity.projectId,
  [`aws:${kind}Tag/dev.eden.environment`]: input.identity.environment,
  [`aws:${kind}Tag/dev.eden.name`]: input.identity.name,
  [`aws:${kind}Tag/dev.eden.provider`]: "aws",
});

function expectGrantConditions({ Action, Resource, Condition }: AwsIamStatement, delegated: boolean) {
  const requestTags = tagConditions("Request");
  const resourceTags = tagConditions("Resource");
  const viaCloudFormation = delegated ? { "ForAnyValue:StringEquals": { "aws:CalledVia": "cloudformation.amazonaws.com" } } : {};
  const inRegion = { StringEquals: { "aws:RequestedRegion": config.region } };
  for (const action of Action) {
    for (const scope of [Resource].flat()) {
      const condition = expect(Condition, `${action} on ${scope}`);
      if (scope === "*") {
        if (action === "elasticfilesystem:CreateFileSystem") {
          condition.toEqual({ StringEquals: { ...inRegion.StringEquals, ...requestTags }, Bool: { "elasticfilesystem:Encrypted": "true" } });
        } else if (action === "ecs:ListTasks" || action === "ecs:ListServices") {
          condition.toEqual({ ...inRegion, ArnEquals: { "ecs:cluster": clusterArn } });
        } else {
          condition.toEqual(action === "ecs:DeregisterTaskDefinition" ? { ...inRegion, ...viaCloudFormation } : inRegion);
        }
      } else if (scope === fileSystemTypeArn || scope === accessPointTypeArn) {
        if (/^elasticfilesystem:(?:Describe|List)/u.test(action)) condition.toBeUndefined();
        else if (action === "elasticfilesystem:TagResource") {
          expect([
            { StringEquals: resourceTags },
            { StringEquals: { ...requestTags, "elasticfilesystem:CreateAction": ["CreateFileSystem", "CreateAccessPoint"] } },
          ]).toContainEqual(Condition);
        } else {
          condition.toEqual({ StringEquals: action === "elasticfilesystem:CreateAccessPoint" ? { ...resourceTags, ...requestTags } : resourceTags });
        }
      } else if (scope === securityGroupTypeArn) {
        const ownedVpc = { StringEquals: resourceTags, ArnEquals: { "ec2:Vpc": vpcArn } };
        if (action === "ec2:CreateSecurityGroup") condition.toEqual({ StringEquals: requestTags });
        else if (action === "ec2:CreateTags") {
          expect([ownedVpc, { StringEquals: { ...requestTags, "ec2:CreateAction": "CreateSecurityGroup" } }]).toContainEqual(Condition);
        } else {
          condition.toEqual(action === "ec2:CreateNetworkInterface" ? { ...ownedVpc, ...viaCloudFormation } : ownedVpc);
        }
      } else if (scope === networkInterfaceTypeArn || subnetArns.includes(scope)) {
        condition.toEqual(action === "ec2:DeleteNetworkInterface"
          ? { ArnEquals: { "ec2:Subnet": subnetArns, "ec2:Vpc": vpcArn }, ...viaCloudFormation }
          : delegated ? viaCloudFormation : undefined);
      } else if (action === "elasticloadbalancing:CreateLoadBalancer") {
        condition.toEqual({
          StringEquals: { ...requestTags, "elasticloadbalancing:Scheme": "internet-facing" },
          "ForAllValues:StringEqualsIgnoreCase": { "elasticloadbalancing:Subnet": config.subnets },
          Null: { "elasticloadbalancing:Subnet": "false" },
        });
      } else if (action === "iam:PassRole") {
        condition.toEqual({ StringEquals: { "iam:PassedToService": scope === roleArn ? "cloudformation.amazonaws.com" : "ecs-tasks.amazonaws.com" } });
      } else if (action === "iam:CreateRole" || action === "iam:PutRolePolicy") {
        const tags = action === "iam:CreateRole" ? requestTags : {};
        condition.toEqual(delegated
          ? action === "iam:CreateRole" ? { StringEquals: tags } : undefined
          : { StringEquals: { ...tags, "iam:PermissionsBoundary": boundaryArn(scope === taskRoles[0] ? "execution" : "task") } });
      }
    }
  }
}

test("binds each IAM action to its resource and grant audience", () => {
  for (const [mode, documents, audiences] of [
    ["default caller", renderAwsDeployerPolicies(input), ["shared", "caller", "provision"]],
    ["bounded caller", renderAwsDeployerPolicies(bounded), ["shared", "caller", "boundedCaller"]],
    ["bounded provisioner", bootstrapGrants(renderAwsServiceRoleBootstrap(bounded)), ["shared", "provision"]],
  ] as const) {
    const statements = documents.flatMap((doc) => doc.Statement);
    const expected = new Set([...scopedGrants, ...accountTypeGrants, ...regionWideGrants].flatMap(({ service, resource, ...groups }) =>
      audiences.flatMap((audience) => (groups[audience]?.split(" ") ?? []).flatMap((action) =>
        [resource].flat().map((scope) => `${service}:${action} on ${scope}`))),
    ));
    const actual = new Set(statements.flatMap(({ Action, Resource }) => Action.flatMap((action) =>
      [Resource].flat().map((scope) => `${action} on ${scope}`),
    )));
    expect(actual, mode).toEqual(expected);
    for (const statement of statements) {
      expect(statement.Effect).toBe("Allow");
      for (const action of statement.Action) expect(action).not.toMatch(/[*?]/u);
      expectGrantConditions(statement, mode === "default caller");
    }
  }
});

const operatorPolicyRoot = join(import.meta.dirname, "../../../docs/aws-policy");

async function readOperatorPolicy() {
  const files = (await readdir(operatorPolicyRoot)).filter((name) => /^eden-deploy-\d+\.json$/u.test(name)).sort();
  const text = await Promise.all(files.map((name) => readFile(join(operatorPolicyRoot, name), "utf8")));
  const documents = text.map((body) => JSON.parse(body.replaceAll("AWS_ACCOUNT_ID", config.account).replaceAll("AWS_REGION", config.region)) as {
    Version: string; Statement: (AwsIamStatement & { Sid: string })[];
  });
  return { files, text, documents, statements: documents.flatMap((document) => document.Statement) };
}

const arnPattern = (pattern: string) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "u");
// Checks action names and resource ARNs only. It ignores conditions by design: whether AWS grants a request under them is
// proved by the live run under this policy, not modelled here.
const policyAllows = (statements: readonly AwsIamStatement[], action: string, resource?: string) => statements.some((statement) =>
  statement.Action.includes(action) && (resource === undefined || [statement.Resource].flat().some((pattern) => arnPattern(pattern).test(resource))));

// What AWS authorizes besides the named action when Eden sends these requests (Service Authorization Reference operation tables,
// EFS API reference), and the log-group tag aliases the contract keeps until a live trace shows whether they are used.
const requestDependents: Readonly<Record<string, string>> = {
  "cloudformation:CreateStack": "cloudformation:TagResource",
  "cloudformation:UpdateStack": "cloudformation:SetStackPolicy",
  "ecs:RunTask": "iam:PassRole ecs:TagResource",
  "logs:CreateLogGroup": "logs:TagLogGroup",
  "logs:ListTagsForResource": "logs:ListTagsLogGroup",
  "elasticfilesystem:CreateMountTarget": "ec2:CreateNetworkInterface",
  "elasticfilesystem:DeleteMountTarget": "ec2:DeleteNetworkInterface",
  "elasticfilesystem:DescribeMountTargetSecurityGroups": "ec2:DescribeNetworkInterfaceAttribute",
  "elasticfilesystem:ModifyMountTargetSecurityGroups": "ec2:ModifyNetworkInterfaceAttribute",
};

// Reads Eden sends without a resource ID; AWS evaluates them on "*", so an ARN grant does not cover them.
const unfilteredReads = ["elasticfilesystem:DescribeFileSystems", "secretsmanager:ListSecrets", "logs:DescribeLogGroups"];

// The permissions each resource type's CloudFormation registry schema lists for its create, read, update and delete handlers,
// without those that only properties Eden's template never sets need (KMS keys, Cognito, log deliveries, replication, backup and
// lifecycle policies, repository policies, attached or boundary policies) and without deletes of the retained file system and
// log group. docs/aws.md lists what is left out. In caller mode CloudFormation sends these with the deployer's credentials.
const cloudFormationHandlers: Readonly<Record<string, string>> = {
  "AWS::EC2::SecurityGroup": "ec2:AuthorizeSecurityGroupEgress ec2:AuthorizeSecurityGroupIngress ec2:CreateSecurityGroup ec2:CreateTags ec2:DeleteSecurityGroup ec2:DeleteTags ec2:DescribeInstances ec2:DescribeSecurityGroups ec2:RevokeSecurityGroupEgress ec2:RevokeSecurityGroupIngress",
  "AWS::EC2::SecurityGroupIngress": "ec2:AuthorizeSecurityGroupIngress ec2:DescribeSecurityGroupRules ec2:DescribeSecurityGroups ec2:RevokeSecurityGroupIngress",
  "AWS::ECR::Repository": "ecr:CreateRepository ecr:DeleteRepository ecr:DescribeRepositories ecr:GetLifecyclePolicy ecr:GetRepositoryPolicy ecr:ListTagsForResource ecr:TagResource ecr:UntagResource",
  "AWS::ECS::Cluster": "ecs:CreateCluster ecs:DeleteCluster ecs:DescribeClusters ecs:ListTagsForResource ecs:TagResource ecs:UntagResource",
  "AWS::ECS::Service": "ecs:CreateService ecs:DeleteService ecs:DescribeServiceDeployments ecs:DescribeServices ecs:ListServiceDeployments ecs:ListTagsForResource ecs:StopServiceDeployment ecs:TagResource ecs:UntagResource ecs:UpdateService iam:PassRole",
  "AWS::ECS::TaskDefinition": "ecs:DeregisterTaskDefinition ecs:DescribeTaskDefinition ecs:ListTagsForResource ecs:RegisterTaskDefinition ecs:TagResource ecs:UntagResource iam:GetRole iam:PassRole",
  "AWS::EFS::AccessPoint": "elasticfilesystem:CreateAccessPoint elasticfilesystem:DeleteAccessPoint elasticfilesystem:DescribeAccessPoints elasticfilesystem:ListTagsForResource elasticfilesystem:TagResource elasticfilesystem:UntagResource",
  "AWS::EFS::FileSystem": "elasticfilesystem:CreateFileSystem elasticfilesystem:DescribeBackupPolicy elasticfilesystem:DescribeFileSystemPolicy elasticfilesystem:DescribeFileSystems elasticfilesystem:DescribeLifecycleConfiguration elasticfilesystem:DescribeReplicationConfigurations elasticfilesystem:ListTagsForResource elasticfilesystem:PutFileSystemPolicy elasticfilesystem:TagResource elasticfilesystem:UntagResource",
  "AWS::EFS::MountTarget": "elasticfilesystem:CreateMountTarget elasticfilesystem:DeleteMountTarget elasticfilesystem:DescribeMountTargetSecurityGroups elasticfilesystem:DescribeMountTargets elasticfilesystem:ModifyMountTargetSecurityGroups",
  "AWS::ElasticLoadBalancingV2::Listener": "elasticloadbalancing:AddTags elasticloadbalancing:CreateListener elasticloadbalancing:DeleteListener elasticloadbalancing:DescribeListenerAttributes elasticloadbalancing:DescribeListeners elasticloadbalancing:DescribeTags elasticloadbalancing:ModifyListener elasticloadbalancing:ModifyListenerAttributes elasticloadbalancing:RemoveTags",
  "AWS::ElasticLoadBalancingV2::ListenerRule": "elasticloadbalancing:AddTags elasticloadbalancing:CreateRule elasticloadbalancing:DeleteRule elasticloadbalancing:DescribeRules elasticloadbalancing:DescribeTags elasticloadbalancing:ModifyRule elasticloadbalancing:RemoveTags",
  "AWS::ElasticLoadBalancingV2::LoadBalancer": "ec2:DescribeIpamPools ec2:GetSecurityGroupsForVpc ec2:ValidateSecurityGroupQuotasForInterface elasticloadbalancing:AddTags elasticloadbalancing:CreateLoadBalancer elasticloadbalancing:DeleteLoadBalancer elasticloadbalancing:DescribeCapacityReservation elasticloadbalancing:DescribeLoadBalancerAttributes elasticloadbalancing:DescribeLoadBalancers elasticloadbalancing:DescribeTags elasticloadbalancing:ModifyLoadBalancerAttributes elasticloadbalancing:RemoveTags elasticloadbalancing:SetIpAddressType elasticloadbalancing:SetSecurityGroups elasticloadbalancing:SetSubnets",
  "AWS::ElasticLoadBalancingV2::TargetGroup": "ec2:DescribeVpcs elasticloadbalancing:AddTags elasticloadbalancing:CreateTargetGroup elasticloadbalancing:DeleteTargetGroup elasticloadbalancing:DescribeTags elasticloadbalancing:DescribeTargetGroupAttributes elasticloadbalancing:DescribeTargetGroups elasticloadbalancing:DescribeTargetHealth elasticloadbalancing:ModifyTargetGroup elasticloadbalancing:ModifyTargetGroupAttributes elasticloadbalancing:RemoveTags",
  "AWS::IAM::Role": "iam:CreateRole iam:DeleteRole iam:DeleteRolePolicy iam:GetRole iam:GetRolePolicy iam:ListAttachedRolePolicies iam:ListRolePolicies iam:PutRolePolicy iam:TagRole iam:UntagRole",
  "AWS::IAM::RolePolicy": "iam:DeleteRolePolicy iam:GetRolePolicy iam:PutRolePolicy",
  "AWS::Logs::LogGroup": "logs:CreateLogGroup logs:DescribeIndexPolicies logs:DescribeLogGroups logs:DescribeResourcePolicies logs:GetDataProtectionPolicy logs:ListTagsForResource logs:PutRetentionPolicy logs:TagResource logs:UntagResource",
  "AWS::SecretsManager::Secret": "secretsmanager:CreateSecret secretsmanager:DeleteSecret secretsmanager:DescribeSecret secretsmanager:GetSecretValue secretsmanager:TagResource secretsmanager:UntagResource",
};

// Reads CloudFormation itself made with the deployer's credentials before creating the stack, in the CloudTrail of the live
// run on 2026-12-19; no registry schema lists them.
const cloudFormationChecks = ["iam:GetAccountSummary", "servicequotas:GetServiceQuota", "ec2:DescribeNetworkAcls"];

test("the documented operator policy allows every AWS request Eden and CloudFormation send for it, and nothing else", async () => {
  const { files, text, documents, statements } = await readOperatorPolicy();
  expect(files.length).toBeGreaterThan(0);
  for (const [index, document] of documents.entries()) {
    expect(document.Version).toBe("2012-10-17");
    expect(JSON.stringify(JSON.parse(text[index]!)).length, files[index]).toBeLessThanOrEqual(6144);
  }
  const sent = new Set(AWS_REQUEST_ACTIONS);
  for (const action of sent) expect(policyAllows(statements, action), `${action} is sent by Eden`).toBe(true);
  for (const action of unfilteredReads) expect(policyAllows(statements, action, "*"), `${action} without a resource ID`).toBe(true);
  for (const statement of renderAwsDeployerPolicies(input).flatMap((document) => document.Statement)) {
    for (const action of statement.Action.filter((name) => sent.has(name))) {
      for (const resource of [statement.Resource].flat()) {
        expect(policyAllows(statements, action, resource), `${action} on ${resource}`).toBe(true);
      }
    }
  }

  const foundation = renderAwsStackPhase(input, { phase: "foundation", nonce });
  const candidate = renderAwsStackPhase(input, { phase: "candidate", candidate: release });
  if (foundation.phase !== "foundation" || candidate.phase !== "candidate") throw new Error("Unexpected AWS stack phase");
  const types = new Set([foundation, candidate].flatMap((change) => Object.values(change.template.Resources).map((resource) => resource.Type)));
  expect([...types].sort(), "every template resource type has its handler permissions").toEqual(Object.keys(cloudFormationHandlers).sort());
  const handled = new Set(Object.values(cloudFormationHandlers).flatMap((actions) => actions.split(" ")));
  for (const action of handled) expect(policyAllows(statements, action), `${action} is sent by CloudFormation`).toBe(true);
  for (const action of cloudFormationChecks) expect(policyAllows(statements, action, "*"), `${action} is CloudFormation's own check`).toBe(true);

  const dependents = new Set(Object.entries(requestDependents).filter(([action]) => sent.has(action) || handled.has(action))
    .flatMap(([, actions]) => actions.split(" ")));
  for (const action of dependents) expect(policyAllows(statements, action), `${action} is authorized with a request`).toBe(true);
  const needed = new Set([...sent, ...handled, ...dependents, ...cloudFormationChecks]);
  for (const action of statements.flatMap((statement) => statement.Action)) expect(needed.has(action), `${action} is needed`).toBe(true);

  const owned = { "dev.eden.manager": "eden", "dev.eden.provider": "aws" };
  for (const [key, value] of Object.entries(owned)) expect(foundation.tags).toContainEqual({ Key: key, Value: value });
  for (const statement of statements) {
    expect(statement.Effect).toBe("Allow");
    for (const action of statement.Action) expect(action).not.toMatch(/[*?]/u);
    for (const [key, value] of Object.entries(statement.Condition?.StringEquals ?? {})) {
      const tag = /^aws:(?:Request|Resource)Tag\/(.+)$/u.exec(key)?.[1];
      if (tag !== undefined) expect(value, `${statement.Sid} ${key}`).toBe(owned[tag as keyof typeof owned]);
    }
  }
});

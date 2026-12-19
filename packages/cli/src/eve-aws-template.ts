import { createHash } from "node:crypto";

import { awsPartition, type AwsConfig } from "./eve-aws-config.js";
import {
  AWS_DIGEST, AWS_ENV_NAME, AWS_FENCE_REFUSED_ENV_KEYS, AWS_GENERATION_ID, AWS_SESSIONS_PATH, AWS_UUID, awsFailure,
  awsResourceNames, awsStackName, awsTags, validateAwsHarnessOptions, type AwsHarnessOptions, type AwsTargetIdentity,
} from "./eve-aws-contract.js";
import { EVE_RESERVED_HOST_VARIABLES } from "./eve-runtime-config.js";
import { EveCliError } from "./eve.js";

type CfnValue = string | number | boolean | readonly CfnValue[] | { readonly [key: string]: CfnValue };
type CfnObject = { readonly [key: string]: CfnValue };

export interface AwsCfnTemplate {
  readonly AWSTemplateFormatVersion: "2010-09-09";
  readonly Description: string;
  readonly Parameters?: Readonly<Record<string, CfnObject>>;
  readonly Mappings?: Readonly<Record<string, Readonly<Record<string, CfnObject>>>>;
  readonly Resources: Readonly<Record<string, CfnObject>>;
  readonly Outputs?: Readonly<Record<string, CfnObject>>;
}

export interface AwsStackInput extends AwsHarnessOptions {
  readonly config: AwsConfig;
  readonly identity: AwsTargetIdentity;
}

export interface AwsCandidateInput {
  readonly release: string;
  readonly imageDigest: string;
  readonly secretVersion: string;
  readonly secretKeys: readonly string[];
  readonly entrySource: string;
  readonly connectivitySource: string;
}

type AwsStackPhase =
  | { readonly phase: "foundation" | "quiesce"; readonly nonce: string }
  | { readonly phase: "candidate"; readonly candidate: AwsCandidateInput }
  | { readonly phase: "activate" };

type StackParameter =
  | { readonly ParameterKey: string; readonly ParameterValue: string }
  | { readonly ParameterKey: string; readonly UsePreviousValue: true };

export type AwsStackChange = (
  | { readonly phase: "foundation"; readonly template: AwsCfnTemplate; readonly stackPolicy: CfnObject; readonly tags: readonly CfnObject[] }
  | { readonly phase: "candidate"; readonly template: AwsCfnTemplate; readonly stackPolicy: CfnObject }
  | { readonly phase: "quiesce" | "activate"; readonly usePreviousTemplate: true }
) & { readonly parameters: readonly StackParameter[] };

const ref = (logicalId: string) => ({ Ref: logicalId });
const attribute = (logicalId: string, property: string) => ({ "Fn::GetAtt": [logicalId, property] });
const concatenate = (...values: CfnValue[]) => ({ "Fn::Join": ["", values] });
const resource = (Type: string, Properties: CfnObject, extra?: CfnObject): CfnObject => ({ Type, Properties, ...extra });
const parameters = {
  OperationNonce: { Type: "String", AllowedPattern: "[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}" },
  DesiredCount: { Type: "Number", AllowedValues: [0, 1] },
} as const;
const retained = { DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" } as const;
const DB_URL = "WORKFLOW_POSTGRES_URL";
const ENTRY = { "Fn::FindInMap": ["EdenEntry", "Source", "Value"] } as const;

export function awsBoundaryArns(config: AwsConfig, selector: AwsTargetIdentity) {
  const stem = awsStackName(selector);
  const prefix = `arn:${awsPartition(config.region)}:iam::${config.account}:policy/eden/${stem}`;
  return { provisioner: `${prefix}-cfn-boundary`, execution: `${prefix}-execution-boundary`, task: `${prefix}-task-boundary` };
}

export function validateAwsSecretKeys(keys: readonly string[]): void {
  if (!keys.includes(DB_URL)) throw awsFailure("EVE_AWS_POSTGRES_UNAVAILABLE", "The explicit runtime environment must contain WORKFLOW_POSTGRES_URL.");
  const host = new Set<string>([
    ...EVE_RESERVED_HOST_VARIABLES, ...AWS_FENCE_REFUSED_ENV_KEYS, "PATH", "HOME", "PWD", "TMPDIR", "CBOR_NATIVE_ACCELERATION_DISABLED",
  ]);
  if (new Set(keys).size !== keys.length ||
      keys.some((key) => !AWS_ENV_NAME.test(key) || host.has(key) || /^(?:AWS|ECS|DOCKER|EDEN_AWS|NODE|LD|DYLD)_/u.test(key))) {
    throw new EveCliError({
      code: "EVE_ENV_RESERVED_VARIABLE",
      message: "The AWS runtime environment contains an invalid, repeated or reserved variable name.",
      source: "aws",
      remediation: "Remove invalid, repeated or reserved names, including AWS, ECS and fence controls, from the explicit env file (--env-file), then rerun preflight.",
    });
  }
}

export function awsTemplateDigest(template: AwsCfnTemplate): string {
  const ordered = (value: CfnValue): CfnValue => {
    if (Array.isArray(value)) return value.map((part: CfnValue) => ordered(part));
    if (typeof value !== "object") return value;
    const object = value as CfnObject;
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, ordered(object[key]!) as CfnValue]));
  };
  return createHash("sha256").update(JSON.stringify(ordered({ ...template }))).digest("hex");
}

function cfnTags(input: AwsStackInput, role: string, release?: string): CfnObject[] {
  return Object.entries(awsTags(input.identity, role, release, input.harnessTags)).map(([Key, Value]) => ({ Key, Value }));
}

function foundation(input: AwsStackInput) {
  const { config, identity } = input;
  const names = awsResourceNames(identity);
  const partition = awsPartition(config.region);
  const boundaries = config.cfnRoleArn === undefined ? undefined : awsBoundaryArns(config, identity);
  const configuredRoleName = config.cfnRoleArn?.split("/").at(-1)?.toLowerCase();
  if (configuredRoleName === names.executionRole || configuredRoleName === names.taskRole) {
    throw awsFailure("EVE_AWS_CONFIG_INVALID", "AWS config cfnRoleArn cannot name an ECS task or execution role.");
  }
  const trust = {
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Action: "sts:AssumeRole",
      Principal: { Service: "ecs-tasks.amazonaws.com" },
      Condition: {
        StringEquals: { "aws:SourceAccount": config.account },
        ArnLike: { "aws:SourceArn": `arn:${partition}:ecs:${config.region}:${config.account}:*` },
      },
    }],
  };
  const resources = {
    Repository: resource("AWS::ECR::Repository", {
      RepositoryName: names.repository,
      ImageTagMutability: "IMMUTABLE",
      EmptyOnDelete: false,
      Tags: cfnTags(input, "repository"),
    }),
    Cluster: resource("AWS::ECS::Cluster", { ClusterName: names.cluster, Tags: cfnTags(input, "cluster") }),
    LogGroup: resource("AWS::Logs::LogGroup", {
      LogGroupName: names.logGroup,
      RetentionInDays: 7,
      Tags: cfnTags(input, "log-group"),
    }, retained),
    RuntimeSecret: resource("AWS::SecretsManager::Secret", {
      Name: names.secret,
      Tags: cfnTags(input, "runtime-secret"),
    }),
    ExecutionRole: resource("AWS::IAM::Role", {
      RoleName: names.executionRole,
      AssumeRolePolicyDocument: trust,
      ...(boundaries === undefined ? {} : { PermissionsBoundary: boundaries.execution }),
      Policies: [{
        PolicyName: "eden-execution",
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [
            { Effect: "Allow", Action: ["ecr:GetAuthorizationToken"], Resource: "*", Condition: { StringEquals: { "aws:RequestedRegion": config.region } } },
            {
              Effect: "Allow",
              Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"],
              Resource: attribute("Repository", "Arn"),
            },
            {
              Effect: "Allow",
              Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
              Resource: `arn:${partition}:logs:${config.region}:${config.account}:log-group:${names.logGroup}:log-stream:*`,
            },
            { Effect: "Allow", Action: ["secretsmanager:GetSecretValue"], Resource: ref("RuntimeSecret") },
          ],
        },
      }],
      Tags: cfnTags(input, "execution-role"),
    }),
    TaskRole: resource("AWS::IAM::Role", {
      RoleName: names.taskRole,
      AssumeRolePolicyDocument: trust,
      ...(boundaries === undefined ? {} : { PermissionsBoundary: boundaries.task }),
      Tags: cfnTags(input, "task-role"),
    }),
    TaskSecurityGroup: resource("AWS::EC2::SecurityGroup", {
      VpcId: config.vpc,
      GroupName: names.taskSecurityGroup,
      GroupDescription: "Eden Fargate task network",
      SecurityGroupEgress: [{ IpProtocol: "-1", CidrIp: "0.0.0.0/0" }],
      Tags: cfnTags(input, "task-security-group"),
    }),
    AlbSecurityGroup: resource("AWS::EC2::SecurityGroup", {
      VpcId: config.vpc,
      GroupName: names.albSecurityGroup,
      GroupDescription: "Eden public HTTPS load balancer",
      SecurityGroupIngress: [{ IpProtocol: "tcp", FromPort: 443, ToPort: 443, CidrIp: "0.0.0.0/0" }],
      SecurityGroupEgress: [{ IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, DestinationSecurityGroupId: ref("TaskSecurityGroup") }],
      Tags: cfnTags(input, "alb-security-group"),
    }),
    TaskIngress: resource("AWS::EC2::SecurityGroupIngress", {
      GroupId: ref("TaskSecurityGroup"),
      IpProtocol: "tcp",
      FromPort: 8080,
      ToPort: 8080,
      SourceSecurityGroupId: ref("AlbSecurityGroup"),
    }),
    EfsSecurityGroup: resource("AWS::EC2::SecurityGroup", {
      VpcId: config.vpc,
      GroupName: names.efsSecurityGroup,
      GroupDescription: "Eden EFS mount targets",
      SecurityGroupIngress: [{ IpProtocol: "tcp", FromPort: 2049, ToPort: 2049, SourceSecurityGroupId: ref("TaskSecurityGroup") }],
      // EFS mount targets don't use outbound rules. This explicit rule prevents
      // CloudFormation from adding default allow-all IPv4 and IPv6 egress.
      SecurityGroupEgress: [{ IpProtocol: "icmp", FromPort: 252, ToPort: 86, CidrIp: "255.255.255.255/32" }],
      Tags: cfnTags(input, "efs-security-group"),
    }),
    FileSystem: resource("AWS::EFS::FileSystem", {
      Encrypted: true,
      PerformanceMode: "generalPurpose",
      ThroughputMode: "bursting",
      FileSystemTags: cfnTags(input, "file-system"),
      FileSystemPolicy: {
        Version: "2012-10-17",
        Statement: [
          { Effect: "Deny", Principal: "*", Action: ["elasticfilesystem:ClientRootAccess"], Resource: "*" },
          {
            Effect: "Deny", Principal: "*", Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource: "*",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          },
          {
            Effect: "Deny", Principal: "*", Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"], Resource: "*",
            Condition: { ArnNotEquals: { "aws:PrincipalArn": attribute("TaskRole", "Arn") } },
          },
        ],
      },
    }, retained),
    AccessPoint: resource("AWS::EFS::AccessPoint", {
      FileSystemId: ref("FileSystem"),
      PosixUser: { Uid: "1000", Gid: "1000" },
      RootDirectory: { Path: "/eden", CreationInfo: { OwnerUid: "1000", OwnerGid: "1000", Permissions: "0700" } },
      AccessPointTags: cfnTags(input, "access-point"),
    }),
    MountA: resource("AWS::EFS::MountTarget", {
      FileSystemId: ref("FileSystem"), SubnetId: config.subnets[0], SecurityGroups: [ref("EfsSecurityGroup")],
    }),
    MountB: resource("AWS::EFS::MountTarget", {
      FileSystemId: ref("FileSystem"), SubnetId: config.subnets[1], SecurityGroups: [ref("EfsSecurityGroup")],
    }),
    TaskMountPolicy: resource("AWS::IAM::RolePolicy", {
      PolicyName: "eden-sessions",
      RoleName: ref("TaskRole"),
      PolicyDocument: {
        Version: "2012-10-17",
        Statement: [{
          Effect: "Allow",
          Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"],
          Resource: attribute("FileSystem", "Arn"),
          Condition: {
            StringEquals: { "elasticfilesystem:AccessPointArn": attribute("AccessPoint", "Arn") },
            Bool: { "elasticfilesystem:AccessedViaMountTarget": "true" },
          },
        }],
      },
    }),
    Alb: resource("AWS::ElasticLoadBalancingV2::LoadBalancer", {
      Name: names.loadBalancer,
      Scheme: "internet-facing",
      Type: "application",
      IpAddressType: "ipv4",
      Subnets: config.subnets,
      SecurityGroups: [ref("AlbSecurityGroup")],
      LoadBalancerAttributes: [{ Key: "idle_timeout.timeout_seconds", Value: "300" }],
      Tags: [...cfnTags(input, "alb"), { Key: "dev.eden.operation", Value: ref("OperationNonce") }],
    }),
    TargetGroup: resource("AWS::ElasticLoadBalancingV2::TargetGroup", {
      Name: names.targetGroup,
      VpcId: config.vpc,
      TargetType: "ip",
      IpAddressType: "ipv4",
      Protocol: "HTTP",
      Port: 8080,
      HealthCheckPath: "/eve/v1/health",
      Matcher: { HttpCode: "200" },
      Tags: cfnTags(input, "target-group"),
    }),
    Listener: resource("AWS::ElasticLoadBalancingV2::Listener", {
      LoadBalancerArn: ref("Alb"),
      Port: 443,
      Protocol: "HTTPS",
      Certificates: [{ CertificateArn: config.certificateArn }],
      SslPolicy: "ELBSecurityPolicy-TLS13-1-2-2021-06",
      DefaultActions: [{ Type: "fixed-response", FixedResponseConfig: { StatusCode: "404", ContentType: "text/plain" } }],
    }),
    Route: resource("AWS::ElasticLoadBalancingV2::ListenerRule", {
      ListenerArn: ref("Listener"),
      Priority: 1,
      Conditions: [
        { Field: "host-header", HostHeaderConfig: { Values: [config.hostname] } },
        { Field: "path-pattern", PathPatternConfig: { Values: ["/eve/v1/*"] } },
      ],
      Actions: [{ Type: "forward", TargetGroupArn: ref("TargetGroup") }],
    }),
  };
  const outputs = {
    OperationNonce: { Value: ref("OperationNonce") },
    DesiredCount: { Value: ref("DesiredCount") },
    RepositoryUri: { Value: attribute("Repository", "RepositoryUri") },
    RepositoryArn: { Value: attribute("Repository", "Arn") },
    ClusterArn: { Value: attribute("Cluster", "Arn") },
    ExecutionRoleArn: { Value: attribute("ExecutionRole", "Arn") },
    TaskRoleArn: { Value: attribute("TaskRole", "Arn") },
    FileSystemId: { Value: ref("FileSystem") },
    AccessPointId: { Value: ref("AccessPoint") },
    LogGroupName: { Value: ref("LogGroup") },
    RuntimeSecretArn: { Value: ref("RuntimeSecret") },
    AlbDnsName: { Value: attribute("Alb", "DNSName") },
    TargetGroupArn: { Value: ref("TargetGroup") },
    TaskSecurityGroupId: { Value: ref("TaskSecurityGroup") },
  };
  return { resources, outputs };
}

function candidateResources(input: AwsStackInput, candidate: AwsCandidateInput) {
  const { config, identity } = input;
  const names = awsResourceNames(identity);
  if (!AWS_GENERATION_ID.test(candidate.release) || !AWS_DIGEST.test(candidate.imageDigest) || !AWS_UUID.test(candidate.secretVersion) ||
      !candidate.entrySource || !candidate.connectivitySource) {
    throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The AWS candidate needs an exact generation, image digest, secret version and reviewed entries.");
  }
  validateAwsSecretKeys(candidate.secretKeys);
  const taskDefinition = (mode: "serve" | "probe" | "migrate", family: string, name: string) => {
    const serving = mode === "serve";
    return resource("AWS::ECS::TaskDefinition", {
      Family: family,
      RequiresCompatibilities: ["FARGATE"],
      NetworkMode: "awsvpc",
      RuntimePlatform: { CpuArchitecture: "X86_64", OperatingSystemFamily: "LINUX" },
      Cpu: "256",
      Memory: String(serving ? input.harnessMemoryMiB ?? 512 : 512),
      ExecutionRoleArn: attribute("ExecutionRole", "Arn"),
      ...(serving ? {
        TaskRoleArn: attribute("TaskRole", "Arn"),
        Volumes: [{
          Name: "sessions",
          EFSVolumeConfiguration: {
            FilesystemId: ref("FileSystem"),
            TransitEncryption: "ENABLED",
            AuthorizationConfig: { AccessPointId: ref("AccessPoint"), IAM: "ENABLED" },
          },
        }],
      } : {}),
      ContainerDefinitions: [{
        Name: name,
        Image: concatenate(attribute("Repository", "RepositoryUri"), "@", candidate.imageDigest),
        Essential: true,
        WorkingDirectory: "/workspace",
        EntryPoint: ["node", "--input-type=commonjs", "-e", mode === "probe" ? candidate.connectivitySource : ENTRY, "--"],
        Command: [mode],
        StopTimeout: 30,
        ...(mode === "probe" ? {} : { LinuxParameters: { InitProcessEnabled: true } }),
        RestartPolicy: { Enabled: false },
        Secrets: (serving ? [...candidate.secretKeys].sort() : [DB_URL]).map((key) => ({
          Name: key,
          ValueFrom: concatenate(ref("RuntimeSecret"), `:${key}::${candidate.secretVersion}`),
        })),
        ...(serving ? {
          PortMappings: [{ ContainerPort: 8080, Protocol: "tcp" }],
          MountPoints: [{ SourceVolume: "sessions", ContainerPath: AWS_SESSIONS_PATH, ReadOnly: false }],
        } : {}),
        LogConfiguration: {
          LogDriver: "awslogs",
          Options: { "awslogs-group": ref("LogGroup"), "awslogs-region": config.region, "awslogs-stream-prefix": name },
        },
      }],
      Tags: cfnTags(input, serving ? "service" : name, candidate.release),
    });
  };
  return {
    ServiceDefinition: taskDefinition("serve", names.serviceFamily, "eve"),
    ConnectivityDefinition: taskDefinition("probe", names.connectivityFamily, "connectivity"),
    MigrationDefinition: taskDefinition("migrate", names.migrationFamily, "migration"),
    Service: resource("AWS::ECS::Service", {
      ServiceName: names.service,
      Cluster: ref("Cluster"),
      TaskDefinition: ref("ServiceDefinition"),
      DesiredCount: ref("DesiredCount"),
      LaunchType: "FARGATE",
      PlatformVersion: "1.4.0",
      SchedulingStrategy: "REPLICA",
      AvailabilityZoneRebalancing: "DISABLED",
      DeploymentController: { Type: "ECS" },
      DeploymentConfiguration: {
        MinimumHealthyPercent: 0,
        MaximumPercent: 100,
        DeploymentCircuitBreaker: { Enable: true, Rollback: false },
      },
      EnableExecuteCommand: false,
      PropagateTags: "TASK_DEFINITION",
      NetworkConfiguration: {
        AwsvpcConfiguration: {
          AssignPublicIp: "ENABLED",
          Subnets: config.subnets,
          SecurityGroups: [ref("TaskSecurityGroup"), ...(config.dbSecurityGroup === undefined ? [] : [config.dbSecurityGroup])],
        },
      },
      LoadBalancers: [{ ContainerName: "eve", ContainerPort: 8080, TargetGroupArn: ref("TargetGroup") }],
      Tags: cfnTags(input, "service"),
    }, { DependsOn: ["Route", "TaskIngress", "MountA", "MountB", "TaskMountPolicy"] }),
  };
}

const TASK_DEFINITION_IDS = ["ServiceDefinition", "ConnectivityDefinition", "MigrationDefinition"];

export function awsStackProtection(logicalIds: readonly string[]): CfnObject {
  return {
    Statement: [
      { Effect: "Allow", Action: ["Update:Modify", "Update:Replace", "Update:Delete"], Principal: "*", Resource: "*" },
      { Effect: "Deny", Action: ["Update:Replace", "Update:Delete"], Principal: "*", Resource: logicalIds.map((id) => `LogicalResourceId/${id}`) },
    ],
  };
}

// The protection every candidate phase renders, whatever the candidate holds: the foundation's ids and Service.
export function awsCandidateStackProtection(input: AwsStackInput): CfnObject {
  return awsStackProtection([...Object.keys(foundation(input).resources), "Service"]);
}

export function awsProtectedLogicalIds(template: AwsCfnTemplate): readonly string[] {
  const ids = Object.keys(template.Resources);
  return ids.includes("Service") ? ids.filter((id) => !TASK_DEFINITION_IDS.includes(id)) : ids;
}

export function renderAwsStackPhase(input: AwsStackInput, phase: AwsStackPhase): AwsStackChange {
  validateAwsHarnessOptions(input);
  if (phase.phase === "foundation" || phase.phase === "quiesce") {
    if (!AWS_UUID.test(phase.nonce)) throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The AWS operation nonce is not a UUID.");
  }
  const changeParameters: readonly StackParameter[] = [
    phase.phase === "foundation" || phase.phase === "quiesce"
      ? { ParameterKey: "OperationNonce", ParameterValue: phase.nonce }
      : { ParameterKey: "OperationNonce", UsePreviousValue: true },
    { ParameterKey: "DesiredCount", ParameterValue: phase.phase === "activate" ? "1" : "0" },
  ];
  if (phase.phase === "quiesce" || phase.phase === "activate") {
    return { phase: phase.phase, usePreviousTemplate: true, parameters: changeParameters };
  }
  const base = foundation(input);
  if (phase.phase === "foundation") {
    return {
      phase: "foundation",
      parameters: changeParameters,
      tags: cfnTags(input, "stack"),
      stackPolicy: awsStackProtection(Object.keys(base.resources)),
      template: inline({
        AWSTemplateFormatVersion: "2010-09-09",
        Description: "Eden AWS target foundation",
        Parameters: parameters,
        Resources: base.resources,
        Outputs: base.outputs,
      }),
    };
  }
  if (phase.phase !== "candidate") throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The AWS stack phase is not recognized.");
  const candidate = inline({
    AWSTemplateFormatVersion: "2010-09-09",
    Description: "Eden AWS target and digest-pinned task definitions",
    Parameters: parameters,
    Mappings: { EdenEntry: { Source: { Value: phase.candidate.entrySource } } },
    Resources: { ...base.resources, ...candidateResources(input, phase.candidate) },
    Outputs: {
      ...base.outputs,
      ServiceArn: { Value: attribute("Service", "ServiceArn") },
      ServiceTaskDefinitionArn: { Value: ref("ServiceDefinition") },
      ConnectivityTaskDefinitionArn: { Value: ref("ConnectivityDefinition") },
      MigrationTaskDefinitionArn: { Value: ref("MigrationDefinition") },
    },
  });
  return {
    phase: "candidate",
    parameters: changeParameters,
    stackPolicy: awsCandidateStackProtection(input),
    template: candidate,
  };
}

function inline(template: AwsCfnTemplate): AwsCfnTemplate {
  if (Buffer.byteLength(JSON.stringify(template), "utf8") > 51_200) {
    throw new EveCliError({
      code: "EVE_RUNTIME_INJECTION_INVALID", message: "The AWS task configuration exceeds the CloudFormation inline template limit.", source: "aws",
      remediation: "Remove unused variables from the explicit env file or use an Eden build with a smaller AWS entry, then retry.",
    });
  }
  return template;
}

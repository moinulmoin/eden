import { type AwsConfig, awsPartition } from "./eve-aws-config.js";
import { type AwsSelector, awsFailure, awsIdentityTags, awsResourceNames } from "./eve-aws-contract.js";
import { awsLayout, pinAwsBirth, readAwsHistory } from "./eve-aws-state.js";
import { awsBoundaryArns, type AwsCfnTemplate, type AwsStackInput } from "./eve-aws-template.js";

type Condition = Readonly<Record<string, Readonly<Record<string, string | readonly string[]>>>>;

export interface AwsIamStatement {
  readonly Effect: "Allow";
  readonly Action: readonly string[];
  readonly Resource: string | readonly string[];
  readonly Condition?: Condition;
}

interface AwsIamPolicy {
  readonly Version: "2012-10-17";
  readonly Statement: readonly AwsIamStatement[];
}

function iam(input: AwsStackInput) {
  const { config, identity } = input;
  const { region, account } = config;
  const partition = awsPartition(region);
  const names = awsResourceNames(identity);
  const arn = (service: string, path: string, global = false) => `arn:${partition}:${service}:${global ? "" : region}:${account}:${path}`;
  const roles = [arn("iam", `role/${names.executionRole}`, true), arn("iam", `role/${names.taskRole}`, true)] as const;
  const stack = arn("cloudformation", `stack/${names.stack}/*`);
  const cluster = arn("ecs", `cluster/${names.cluster}`);
  const service = arn("ecs", `service/${names.cluster}/${names.service}`);
  const tasks = arn("ecs", `task/${names.cluster}/*`);
  const definitions = [names.connectivityFamily, names.migrationFamily, names.serviceFamily].map((family) => arn("ecs", `task-definition/${family}:*`));
  const deployments = arn("ecs", `service-deployment/${names.cluster}/${names.service}/*`);
  const repo = arn("ecr", `repository/${names.repository}`);
  const secret = arn("secretsmanager", `secret:${names.secret}-??????`);
  const logGroup = arn("logs", `log-group:${names.logGroup}`);
  const fileSystems = arn("elasticfilesystem", "file-system/*");
  const accessPoints = arn("elasticfilesystem", "access-point/*");
  const vpc = arn("ec2", `vpc/${config.vpc}`);
  const subnets = config.subnets.map((id) => arn("ec2", `subnet/${id}`));
  const securityGroups = arn("ec2", "security-group/*");
  const interfaces = arn("ec2", "network-interface/*");
  const alb = arn("elasticloadbalancing", `loadbalancer/app/${names.loadBalancer}/*`);
  const listener = arn("elasticloadbalancing", `listener/app/${names.loadBalancer}/*/*`);
  const rule = arn("elasticloadbalancing", `listener-rule/app/${names.loadBalancer}/*/*/*`);
  const targetGroup = arn("elasticloadbalancing", `targetgroup/${names.targetGroup}/*`);
  const identityTags = awsIdentityTags(identity);
  const owned = ["project", "environment", "name", "provider"].map((name) => `dev.eden.${name}`);
  const tags = (prefix: string) => Object.fromEntries(owned.map((key) => [`aws:${prefix}Tag/${key}`, identityTags[key]!]));
  const requestTags = tags("Request");
  const resourceTags = tags("Resource");
  const inRegion = { "aws:RequestedRegion": region };
  const allow = (source: string, actions: string, Resource: AwsIamStatement["Resource"], Condition?: Condition): AwsIamStatement => ({
    Effect: "Allow",
    Action: actions.split(" ").map((action) => `${source}:${action}`),
    Resource,
    ...(Condition === undefined ? {} : { Condition }),
  });
  const ecsPassRole = allow("iam", "PassRole", roles, { StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" } });
  const membership = [
    allow("iam", "GetRole ListRolePolicies ListAttachedRolePolicies ListInstanceProfilesForRole GetRolePolicy", roles),
    allow("ecs", "DescribeClusters", cluster),
    allow("ecs", "DescribeServices ListServiceDeployments", service, { ArnEquals: { "ecs:cluster": cluster } }),
    allow("ecs", "DescribeTasks", tasks, { ArnEquals: { "ecs:cluster": cluster } }),
    allow("ecs", "DescribeServiceDeployments", [service, deployments], { ArnEquals: { "ecs:cluster": cluster } }),
    allow("ecs", "ListTasks ListServices", "*", { StringEquals: inRegion, ArnEquals: { "ecs:cluster": cluster } }),
    allow("ecs", "DescribeTaskDefinition ListTaskDefinitions", "*", { StringEquals: inRegion }),
    allow("ecs", "ListTagsForResource", [cluster, service, tasks, ...definitions]),
    allow("ecr", "DescribeRepositories ListTagsForResource ListImages DescribeImages BatchGetImage BatchCheckLayerAvailability GetRepositoryPolicy GetLifecyclePolicy", repo),
    allow("secretsmanager", "DescribeSecret ListSecretVersionIds GetResourcePolicy", secret),
    allow("logs", "DescribeLogGroups", "*", { StringEquals: inRegion }),
    allow("logs", "ListTagsForResource", logGroup),
    allow("logs", "ListTagsLogGroup", `${logGroup}:*`),
    allow("ec2", "DescribeVpcAttribute", vpc),
    allow("ec2", "DescribeVpcs DescribeSubnets DescribeAvailabilityZones DescribeRouteTables DescribeInternetGateways DescribeSecurityGroups DescribeSecurityGroupRules DescribeSecurityGroupReferences DescribeNetworkInterfaces DescribeVpcBlockPublicAccessOptions DescribeVpcBlockPublicAccessExclusions", "*", { StringEquals: inRegion }),
    allow("elasticfilesystem", "DescribeFileSystems DescribeFileSystemPolicy DescribeMountTargets DescribeMountTargetSecurityGroups", fileSystems),
    allow("elasticfilesystem", "DescribeAccessPoints ListTagsForResource", [fileSystems, accessPoints]),
    allow("elasticloadbalancing", "DescribeLoadBalancers DescribeLoadBalancerAttributes DescribeTargetGroups DescribeTargetGroupAttributes DescribeListeners DescribeListenerCertificates DescribeRules DescribeTags DescribeTargetHealth", "*", { StringEquals: inRegion }),
    allow("application-autoscaling", "DescribeScalableTargets", "*", { StringEquals: inRegion }),
    allow("acm", "DescribeCertificate", config.certificateArn),
  ];
  const direct = [
    allow("cloudformation", "CreateStack", stack, {
      StringEquals: requestTags,
      ...(config.cfnRoleArn === undefined ? { Null: { "cloudformation:RoleArn": "true" } } : { ArnEquals: { "cloudformation:RoleArn": config.cfnRoleArn } }),
    }),
    allow("cloudformation", "UpdateStack DeleteStack", stack, {
      StringEquals: resourceTags,
      ...(config.cfnRoleArn === undefined ? { Null: { "cloudformation:RoleArn": "true" } } : { ArnEquals: { "cloudformation:RoleArn": config.cfnRoleArn } }),
    }),
    allow("cloudformation", "DescribeStacks DescribeStackEvents ListStackResources GetTemplate GetStackPolicy", stack),
    allow("secretsmanager", "ListSecrets", "*", { StringEquals: inRegion }),
    ecsPassRole,
    ...(config.cfnRoleArn === undefined ? [] : [
      allow("iam", "PassRole", config.cfnRoleArn, { StringEquals: { "iam:PassedToService": "cloudformation.amazonaws.com" } }),
      allow("iam", "GetRole", config.cfnRoleArn),
    ]),
    allow("ecs", "RunTask", definitions.slice(0, 2), {
      ArnEquals: { "ecs:cluster": cluster },
      StringEquals: requestTags,
      BoolIfExists: { "ecs:enable-execute-command": "false", "ecs:enable-ebs-volumes": "false" },
    }),
    allow("ecs", "TagResource", tasks, { StringEquals: { "ecs:CreateAction": "RunTask", ...requestTags } }),
    allow("ecr", "InitiateLayerUpload UploadLayerPart CompleteLayerUpload PutImage BatchDeleteImage", repo, { StringEquals: resourceTags }),
    allow("secretsmanager", "PutSecretValue", secret, { StringEquals: resourceTags }),
  ];
  const boundaries = awsBoundaryArns(config, identity);
  const boundaryRoleAction = (actions: string, creation = false): AwsIamStatement[] => {
    const tags = creation ? requestTags : {};
    if (config.cfnRoleArn === undefined) return [allow("iam", actions, roles, creation ? { StringEquals: tags } : undefined)];
    return [
      allow("iam", actions, roles[0], { StringEquals: { ...tags, "iam:PermissionsBoundary": boundaries.execution } }),
      allow("iam", actions, roles[1], { StringEquals: { ...tags, "iam:PermissionsBoundary": boundaries.task } }),
    ];
  };
  const viaFormation: Condition | undefined = config.cfnRoleArn === undefined
    ? { "ForAnyValue:StringEquals": { "aws:CalledVia": "cloudformation.amazonaws.com" } }
    : undefined;
  const provision = [
    ...boundaryRoleAction("CreateRole", true),
    ...boundaryRoleAction("PutRolePolicy"),
    allow("iam", "DeleteRole DeleteRolePolicy TagRole UntagRole", roles),
    ...[
      ["ecs.amazonaws.com", "AWSServiceRoleForECS"],
      ["elasticloadbalancing.amazonaws.com", "AWSServiceRoleForElasticLoadBalancing"],
    ].map(([principal, role]) => allow("iam", "CreateServiceLinkedRole",
      arn("iam", `role/aws-service-role/${principal}/${role}`, true),
      { StringEquals: { "iam:AWSServiceName": principal! } })),
    allow("ecs", "CreateCluster", cluster, { StringEquals: requestTags }),
    allow("ecs", "DeleteCluster", cluster),
    allow("ecs", "CreateService", service, {
      ArnEquals: { "ecs:cluster": cluster }, StringEquals: requestTags,
      ArnLike: { "ecs:task-definition": definitions[2]! },
      BoolIfExists: { "ecs:enable-execute-command": "false", "ecs:enable-ebs-volumes": "false" },
    }),
    allow("ecs", "UpdateService DeleteService", service, { ArnEquals: { "ecs:cluster": cluster } }),
    allow("ecs", "RegisterTaskDefinition", definitions, {
      StringEquals: requestTags,
      "ForAllValues:StringEquals": { "ecs:compute-compatibility": "FARGATE" },
      BoolIfExists: { "ecs:privileged": "false" },
      Null: { "ecs:compute-compatibility": "false" },
    }),
    allow("ecs", "DeregisterTaskDefinition", "*", { StringEquals: inRegion, ...viaFormation }),
    allow("ecs", "TagResource", [cluster, service, ...definitions], { StringEquals: requestTags }),
    allow("ecs", "TagResource UntagResource", [cluster, service, ...definitions], { StringEquals: resourceTags }),
    allow("ecr", "CreateRepository", repo, { StringEquals: requestTags }),
    allow("ecr", "TagResource", repo, { StringEquals: requestTags }),
    allow("ecr", "DeleteRepository TagResource UntagResource", repo, { StringEquals: resourceTags }),
    allow("logs", "CreateLogGroup", `${logGroup}:*`, { StringEquals: requestTags }),
    allow("logs", "TagResource", logGroup, { StringEquals: requestTags }),
    allow("logs", "TagLogGroup", `${logGroup}:*`),
    allow("logs", "PutRetentionPolicy", `${logGroup}:*`),
    allow("secretsmanager", "CreateSecret", secret, {
      StringEquals: { ...requestTags, "secretsmanager:Name": names.secret },
      Null: { "secretsmanager:AddReplicaRegions": "true" },
    }),
    allow("secretsmanager", "TagResource", secret, { StringEquals: requestTags }),
    allow("secretsmanager", "DeleteSecret TagResource UntagResource", secret, { StringEquals: resourceTags }),
    allow("ec2", "CreateSecurityGroup", vpc),
    allow("ec2", "CreateSecurityGroup", securityGroups, { StringEquals: requestTags }),
    allow("ec2", "CreateTags", securityGroups, { StringEquals: { ...requestTags, "ec2:CreateAction": "CreateSecurityGroup" } }),
    allow("ec2", "DeleteSecurityGroup AuthorizeSecurityGroupIngress RevokeSecurityGroupIngress AuthorizeSecurityGroupEgress RevokeSecurityGroupEgress CreateTags DeleteTags",
      securityGroups, { StringEquals: resourceTags, ArnEquals: { "ec2:Vpc": vpc } }),
    allow("ec2", "CreateNetworkInterface", interfaces, viaFormation),
    allow("ec2", "CreateNetworkInterface", subnets, viaFormation),
    allow("ec2", "CreateNetworkInterface", securityGroups, { StringEquals: resourceTags, ArnEquals: { "ec2:Vpc": vpc }, ...viaFormation }),
    allow("ec2", "DeleteNetworkInterface", interfaces, { ArnEquals: { "ec2:Subnet": subnets, "ec2:Vpc": vpc }, ...viaFormation }),
    allow("elasticfilesystem", "CreateFileSystem", "*", { StringEquals: { ...inRegion, ...requestTags }, Bool: { "elasticfilesystem:Encrypted": "true" } }),
    allow("elasticfilesystem", "CreateAccessPoint", fileSystems, { StringEquals: { ...resourceTags, ...requestTags } }),
    allow("elasticfilesystem", "PutFileSystemPolicy CreateMountTarget DeleteMountTarget", fileSystems, { StringEquals: resourceTags }),
    allow("elasticfilesystem", "DeleteAccessPoint", accessPoints, { StringEquals: resourceTags }),
    allow("elasticfilesystem", "TagResource", [fileSystems, accessPoints], {
      StringEquals: { ...requestTags, "elasticfilesystem:CreateAction": ["CreateFileSystem", "CreateAccessPoint"] },
    }),
    allow("elasticfilesystem", "TagResource UntagResource", [fileSystems, accessPoints], { StringEquals: resourceTags }),
    allow("elasticloadbalancing", "CreateLoadBalancer", alb, {
      StringEquals: { ...requestTags, "elasticloadbalancing:Scheme": "internet-facing" },
      "ForAllValues:StringEqualsIgnoreCase": { "elasticloadbalancing:Subnet": config.subnets },
      Null: { "elasticloadbalancing:Subnet": "false" },
    }),
    allow("elasticloadbalancing", "DeleteLoadBalancer ModifyLoadBalancerAttributes", alb, { StringEquals: resourceTags }),
    allow("elasticloadbalancing", "CreateTargetGroup ModifyTargetGroupAttributes DeleteTargetGroup", targetGroup),
    allow("elasticloadbalancing", "CreateListener", alb, { StringEquals: { "elasticloadbalancing:ListenerProtocol": "HTTPS" } }),
    allow("elasticloadbalancing", "ModifyListener DeleteListener CreateRule", listener),
    allow("elasticloadbalancing", "ModifyRule DeleteRule", rule),
    allow("elasticloadbalancing", "AddTags RemoveTags", [alb, targetGroup, listener, rule]),
  ];
  return { stack, membership, direct, provision, ecsPassRole, boundaries };
}

function document(Statement: readonly AwsIamStatement[]): AwsIamPolicy {
  return { Version: "2012-10-17", Statement };
}

function partitionPolicies(statements: readonly AwsIamStatement[]): readonly AwsIamPolicy[] {
  const policies: AwsIamPolicy[] = [];
  let group: AwsIamStatement[] = [];
  for (const statement of statements) {
    if (JSON.stringify(document([...group, statement])).length > 6144) {
      policies.push(document(group));
      group = [];
    }
    group.push(statement);
  }
  return [...policies, document(group)];
}

export function renderAwsDeployerPolicies(input: AwsStackInput): readonly AwsIamPolicy[] {
  const { direct, membership, provision } = iam(input);
  return partitionPolicies([...direct, ...membership, ...(input.config.cfnRoleArn === undefined ? provision : [])]);
}

export async function renderAwsTargetGrants(config: AwsConfig, selector: AwsSelector) {
  const layout = awsLayout(selector);
  const identity = await pinAwsBirth(layout, await readAwsHistory(layout));
  const input = { config, identity };
  return {
    identity, caller: renderAwsDeployerPolicies(input),
    ...(config.cfnRoleArn === undefined ? {} : { bootstrap: renderAwsServiceRoleBootstrap(input) }),
  };
}

export function renderAwsServiceRoleBootstrap(input: AwsStackInput): AwsCfnTemplate {
  const { config, identity } = input;
  const role = config.cfnRoleArn?.split(":role/")[1];
  if (role === undefined) throw awsFailure("EVE_AWS_CONFIG_INVALID", "Set cfnRoleArn to render the optional AWS service role bootstrap.");
  const components = role.split("/");
  const name = components.pop()!;
  const path = components.length === 0 ? "/" : `/${components.join("/")}/`;
  const names = awsResourceNames(identity);
  if (name.toLowerCase() === names.executionRole || name.toLowerCase() === names.taskRole || path.startsWith("/aws-service-role/")) {
    throw awsFailure("EVE_AWS_CONFIG_INVALID", "The optional CloudFormation role cannot use an ECS role name or service-linked role path.");
  }
  const { provision, membership, ecsPassRole, stack, boundaries } = iam(input);
  const callerOnly = /^(?:(?:acm|application-autoscaling):|ec2:(?:DescribeSecurityGroupReferences|DescribeVpcBlockPublicAccessOptions|DescribeVpcBlockPublicAccessExclusions)$|ecs:(?:ListServices|ListTasks|ListTaskDefinitions|DescribeServiceDeployments|ListServiceDeployments)$|ecr:(?:ListImages|DescribeImages|BatchGetImage|BatchCheckLayerAvailability)$|secretsmanager:ListSecretVersionIds$)/u;
  const reads = membership.map(({ Action, ...statement }) => ({
    ...statement, Action: Action.filter((action) => !callerOnly.test(action)),
  })).filter((statement) => statement.Action.length > 0);
  const policies = partitionPolicies([...provision, ...reads, ecsPassRole]).map((policy, index) => {
    const id = `ProvisionerGrant${index + 1}`;
    return [id, {
      Type: "AWS::IAM::ManagedPolicy",
      Properties: {
        ManagedPolicyName: `${names.stack}-cfn-grant-${index + 1}`,
        Path: "/eden/",
        PolicyDocument: { ...policy, Statement: policy.Statement.map((statement) => ({ ...statement })) },
      },
    }] as const;
  });
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: "Eden bounded CloudFormation role; use approved managed permissions boundaries",
    Resources: {
      ...Object.fromEntries(policies),
      ProvisionerRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          RoleName: name,
          Path: path,
          PermissionsBoundary: boundaries.provisioner,
          AssumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [{
              Effect: "Allow",
              Action: "sts:AssumeRole",
              Principal: { Service: "cloudformation.amazonaws.com" },
              Condition: {
                StringEquals: { "aws:SourceAccount": config.account },
                ArnLike: { "aws:SourceArn": stack },
              },
            }],
          },
          ManagedPolicyArns: policies.map(([id]) => ({ Ref: id })),
        },
      },
    },
    Outputs: {
      RoleArn: { Value: { "Fn::GetAtt": ["ProvisionerRole", "Arn"] } },
      RequiredExecutionBoundaryArn: { Value: boundaries.execution },
      RequiredTaskBoundaryArn: { Value: boundaries.task },
    },
  };
}

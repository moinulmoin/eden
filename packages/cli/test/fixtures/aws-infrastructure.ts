import type { AwsData, AwsRead } from "../../src/eve-aws-api.js";
import { awsResourceNames, awsTags } from "../../src/eve-aws-contract.js";
import { awsArn, type AwsStack } from "../../src/eve-aws-stack.js";
import type { AwsNativeIdentity } from "../../src/eve-aws-contract.js";
import { renderAwsStackPhase, type AwsStackInput } from "../../src/eve-aws-template.js";

export function awsInfrastructureFixture(
  selector: AwsStackInput, operation: string, serving = false,
  { ordinal = 1, created = new Date("2026-12-03T12:00:00.000Z") } = {},
) {
  const { config, identity } = selector;
  const names = awsResourceNames(identity);
  const arn = (service: string, path: string) => awsArn(config, service, path);
  const elbArn = (path: string) => arn("elasticloadbalancing", path);
  const nativeId = (first: string) => first.replace(/[a-f0-9]+$/u, (hex) =>
    (BigInt(`0x${hex}`) + BigInt(ordinal - 1)).toString(16).padStart(hex.length, "0"));
  const albPath = `app/${names.loadBalancer}/${nativeId("1111111111111111")}`;
  const listenerPath = `${albPath}/${nativeId("2222222222222222")}`;
  const albDns = `${names.loadBalancer}-${123456789 + ordinal - 1}.elb.${config.region}.amazonaws.com`;
  const taskEni = nativeId("eni-12345678");
  const taskIp = "10.0.1.11";
  // A Fargate task interface as ECS returns it (read live on 2026-12-19): managed by ECS, described by its attachment ARN, attached
  // while the task runs. After the task stops Fargate leaves it detached and available, then in use with no attachment and no
  // owner, then deletes it about three minutes later.
  const taskInterface = (NetworkInterfaceId: string, PrivateIpAddress: string, state: "attached" | "detached" | "leftover" = "attached") => ({
    ...baseEni(NetworkInterfaceId, PrivateIpAddress, config.subnets[0], ids.TaskSecurityGroup,
      ...(config.dbSecurityGroup === undefined ? [] : [config.dbSecurityGroup])),
    Status: state === "detached" ? "available" : "in-use",
    Description: `${arn("ecs", "attachment/")}00000000-0000-4000-8000-${NetworkInterfaceId.slice(-8).padStart(12, "0")}`,
    RequesterManaged: true, RequesterId: "578734482556", InterfaceType: "interface", AvailabilityZone: `${config.region}b`,
    ...(state === "leftover" ? {} : {
      Attachment: { AttachmentId: `eni-attach-${NetworkInterfaceId.slice(-8).padStart(16, "0")}`, InstanceOwnerId: "783565325549",
        Status: state, DeleteOnTermination: true, DeviceIndex: 1 },
    }),
  });
  const ids = {
    TaskRole: names.taskRole,
    LogGroup: names.logGroup,
    AlbSecurityGroup: nativeId("sg-aaaa0000"),
    TaskSecurityGroup: nativeId("sg-bbbb0000"),
    EfsSecurityGroup: nativeId("sg-cccc0000"),
    TaskIngress: nativeId("sgr-11111111111111111"),
    FileSystem: nativeId("fs-aaaaaaaa"),
    AccessPoint: nativeId("fsap-bbbbbbbb"),
    MountA: nativeId("fsmt-aaaaaaaa"),
    MountB: nativeId("fsmt-bbbbbbbb"),
    Alb: elbArn(`loadbalancer/${albPath}`),
    Listener: elbArn(`listener/${listenerPath}`),
    Route: elbArn(`listener-rule/${listenerPath}/${nativeId("3333333333333333")}`),
    TargetGroup: elbArn(`targetgroup/${names.targetGroup}/${nativeId("4444444444444444")}`),
  };
  const defaultRule = elbArn(`listener-rule/${listenerPath}/${nativeId("5555555555555555")}`);
  const taskRoleArn = arn("iam", `role/${names.taskRole}`);
  const logArn = arn("logs", `log-group:${names.logGroup}`);
  const home = { OwnerId: config.account, VpcId: config.vpc };
  // Like real AWS: CloudFormation tags what it creates with the stack id, the stack name and the logical id.
  const logicalIds: Record<string, string> = {
    "alb-security-group": "AlbSecurityGroup", "task-security-group": "TaskSecurityGroup", "efs-security-group": "EfsSecurityGroup",
    "file-system": "FileSystem", "access-point": "AccessPoint", "target-group": "TargetGroup", "log-group": "LogGroup",
  };
  const stackId = arn("cloudformation", `stack/${names.stack}/aaaaaaaa-aaaa-4aaa-8aaa-${nativeId("aaaaaaaaaaaa")}`);
  const createdTags = (role: string): Record<string, string> => ({
    ...awsTags(identity, role, undefined, selector.harnessTags),
    ...(logicalIds[role] === undefined ? {} : {
      "aws:cloudformation:stack-id": stackId, "aws:cloudformation:stack-name": names.stack, "aws:cloudformation:logical-id": logicalIds[role]!,
    }),
  });
  const tags = (role: string) => Object.entries(createdTags(role)).map(([Key, Value]) => ({ Key, Value }));
  const kv = (entries: Record<string, string>) => Object.entries(entries).map(([Key, Value]) => ({ Key, Value }));
  const peer = (GroupId: string) => ({ GroupId, UserId: config.account });
  const rule = (SecurityGroupRuleId: string, GroupId: string, IsEgress: boolean, IpProtocol: string, props: AwsData) => ({
    SecurityGroupRuleId, GroupId, GroupOwnerId: config.account, IsEgress, IpProtocol, ...props,
  });
  const port = (value: number) => ({ FromPort: value, ToPort: value });
  const baseEni = (NetworkInterfaceId: string, PrivateIpAddress: string, SubnetId: string, ...groups: string[]) => ({
    ...home, NetworkInterfaceId, PrivateIpAddress, SubnetId, Groups: groups.map((GroupId) => ({ GroupId })), Status: "in-use",
  });
  const albEni = (id: string, ip: string, subnet: string) => ({
    ...baseEni(id, ip, subnet, ids.AlbSecurityGroup),
    Description: `ELB ${albPath}`, RequesterManaged: true, RequesterId: "amazon-elb", InterfaceType: "interface",
    Attachment: { InstanceOwnerId: "amazon-elb", Status: "attached" },
  });

  const rendered = renderAwsStackPhase(selector, { phase: "foundation", nonce: operation });
  if (rendered.phase !== "foundation") throw new Error("Expected a foundation template");
  const { template } = rendered;
  const members: Record<string, AwsNativeIdentity> = Object.fromEntries(Object.entries(ids).map(([logicalId, id]) => [
    logicalId, { logicalId, kind: template.Resources[logicalId]?.Type as AwsNativeIdentity["kind"], id },
  ]));
  const stack: AwsStack = {
    id: stackId, status: "CREATE_COMPLETE",
    nonce: operation, desired: serving ? 1 : 0, tags: awsTags(identity, "stack", undefined, selector.harnessTags),
    outputs: {
      AlbDnsName: albDns, TargetGroupArn: ids.TargetGroup, FileSystemId: ids.FileSystem, AccessPointId: ids.AccessPoint,
      LogGroupName: ids.LogGroup, TaskRoleArn: taskRoleArn, TaskSecurityGroupId: ids.TaskSecurityGroup,
    },
  };
  const securityGroups = [
    {
      ...home, GroupId: ids.AlbSecurityGroup, GroupName: names.albSecurityGroup, Description: "Eden public HTTPS load balancer",
      Tags: tags("alb-security-group"),
      IpPermissionsEgress: [{ IpProtocol: "tcp", ...port(8080), UserIdGroupPairs: [peer(ids.TaskSecurityGroup)] }],
    },
    {
      ...home, GroupId: ids.TaskSecurityGroup, GroupName: names.taskSecurityGroup, Description: "Eden Fargate task network",
      Tags: tags("task-security-group"),
      IpPermissions: [{ IpProtocol: "tcp", ...port(8080), UserIdGroupPairs: [peer(ids.AlbSecurityGroup)] }],
    },
    {
      ...home, GroupId: ids.EfsSecurityGroup, GroupName: names.efsSecurityGroup, Description: "Eden EFS mount targets",
      Tags: tags("efs-security-group"),
      IpPermissions: [{ IpProtocol: "tcp", ...port(2049), UserIdGroupPairs: [peer(ids.TaskSecurityGroup)] }],
    },
  ];
  const mountA = {
    ...home, MountTargetId: ids.MountA, FileSystemId: ids.FileSystem, SubnetId: config.subnets[0], LifeCycleState: "available",
    NetworkInterfaceId: nativeId("eni-aaaaaaaa"), IpAddress: "10.0.1.9",
  };
  const mountB = {
    ...mountA, MountTargetId: ids.MountB, SubnetId: config.subnets[1], NetworkInterfaceId: nativeId("eni-bbbbbbbb"), IpAddress: "10.0.2.9",
  };
  const fixed = { Type: "fixed-response", Order: 1, FixedResponseConfig: { StatusCode: "404", ContentType: "text/plain", MessageBody: "" } };
  const responses = {
    ingress: { SecurityGroups: securityGroups.slice(1) },
    egress: { SecurityGroups: securityGroups.slice(0, 1) },
    secondMount: { MountTargets: [mountB], Marker: "next-mount" },
    secondCertificate: { Certificates: [{ CertificateArn: config.certificateArn, IsDefault: false }] },
    DescribeSecurityGroups: { SecurityGroups: securityGroups },
    DescribeSecurityGroupReferences: { SecurityGroupReferenceSet: [] },
    DescribeSecurityGroupRules: {
      SecurityGroupRules: [
        rule(nativeId("sgr-21111111111111111"), ids.AlbSecurityGroup, false, "tcp", { ...port(443), CidrIpv4: "0.0.0.0/0" }),
        rule(nativeId("sgr-31111111111111111"), ids.AlbSecurityGroup, true, "tcp", { ...port(8080), ReferencedGroupInfo: peer(ids.TaskSecurityGroup) }),
        rule(ids.TaskIngress, ids.TaskSecurityGroup, false, "tcp", { ...port(8080), ReferencedGroupInfo: peer(ids.AlbSecurityGroup) }),
        rule(nativeId("sgr-41111111111111111"), ids.TaskSecurityGroup, true, "-1", { FromPort: -1, ToPort: -1, CidrIpv4: "0.0.0.0/0" }),
        rule(nativeId("sgr-51111111111111111"), ids.EfsSecurityGroup, false, "tcp", { ...port(2049), ReferencedGroupInfo: peer(ids.TaskSecurityGroup) }),
        rule(nativeId("sgr-61111111111111111"), ids.EfsSecurityGroup, true, "icmp", { FromPort: 252, ToPort: 86, CidrIpv4: "255.255.255.255/32" }),
      ],
    },
    DescribeFileSystems: { FileSystems: [{
      OwnerId: config.account, FileSystemId: ids.FileSystem, FileSystemArn: arn("elasticfilesystem", `file-system/${ids.FileSystem}`),
      NumberOfMountTargets: 2, CreationTime: created, LifeCycleState: "available", Encrypted: true, PerformanceMode: "generalPurpose",
      ThroughputMode: "bursting", Tags: tags("file-system"),
    }] },
    DescribeFileSystemPolicy: { FileSystemId: ids.FileSystem, Policy: JSON.stringify({
      Statement: [
        {
          Condition: { ArnNotEquals: { "aws:PrincipalArn": taskRoleArn } }, Resource: "*", Principal: "*", Effect: "Deny",
          Action: ["elasticfilesystem:ClientWrite", "elasticfilesystem:ClientMount"],
        },
        {
          Condition: { Bool: { "aws:SecureTransport": "false" } }, Principal: "*", Resource: "*", Effect: "Deny",
          Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"],
        },
        { Resource: "*", Effect: "Deny", Principal: "*", Action: "elasticfilesystem:ClientRootAccess" },
      ],
      Version: "2012-10-17",
    }) },
    DescribeAccessPoints: { AccessPoints: [{
      OwnerId: config.account, FileSystemId: ids.FileSystem, AccessPointId: ids.AccessPoint, LifeCycleState: "available",
      AccessPointArn: arn("elasticfilesystem", `access-point/${ids.AccessPoint}`), Tags: tags("access-point"),
      PosixUser: { Uid: 1000, Gid: 1000 },
      RootDirectory: { Path: "/eden", CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: "0700" } },
    }] },
    DescribeMountTargets: { MountTargets: [mountA], NextMarker: "next-mount" },
    DescribeMountTargetSecurityGroups: { SecurityGroups: [ids.EfsSecurityGroup] },
    DescribeLogGroups: { logGroups: [{
      arn: `${logArn}:*`, logGroupArn: logArn, logGroupName: names.logGroup, retentionInDays: 7, creationTime: created.getTime(),
      logGroupClass: "STANDARD",
    }] },
    "CloudWatchLogs:ListTagsForResource": { tags: createdTags("log-group") },
    DescribeLoadBalancers: { LoadBalancers: [{
      VpcId: config.vpc, LoadBalancerArn: ids.Alb, LoadBalancerName: names.loadBalancer, DNSName: albDns, CreatedTime: created,
      Scheme: "internet-facing", Type: "application", IpAddressType: "ipv4", SecurityGroups: [ids.AlbSecurityGroup],
      AvailabilityZones: [{ SubnetId: config.subnets[1], ZoneName: "us-east-1b" }, { SubnetId: config.subnets[0], ZoneName: "us-east-1a" }],
      State: { Code: "active" },
    }] },
    DescribeLoadBalancerAttributes: { Attributes: kv({
      "idle_timeout.timeout_seconds": "300", "access_logs.s3.enabled": "false", "access_logs.s3.prefix": "", "access_logs.s3.bucket": "",
      "deletion_protection.enabled": "false", "routing.http2.enabled": "true", "zonal_shift.config.enabled": "false",
    }) },
    DescribeListeners: { Listeners: [{
      ListenerArn: ids.Listener, LoadBalancerArn: ids.Alb, Port: 443, Protocol: "HTTPS", SslPolicy: "ELBSecurityPolicy-TLS13-1-2-2021-06",
      DefaultActions: [fixed], Certificates: [{ CertificateArn: config.certificateArn }], MutualAuthentication: { Mode: "off" },
    }] },
    DescribeListenerCertificates: { Certificates: [{ CertificateArn: config.certificateArn, IsDefault: true }], NextMarker: "next-cert" },
    DescribeRules: { Rules: [
      { RuleArn: defaultRule, IsDefault: true, Priority: "default", Actions: [fixed], Conditions: [] },
      {
        RuleArn: ids.Route, IsDefault: false, Priority: "1", Conditions: [
          { Field: "path-pattern", Values: ["/eve/v1/*"], PathPatternConfig: { Values: ["/eve/v1/*"] } },
          { Field: "host-header", Values: [config.hostname] },
        ],
        Actions: [{
          Type: "forward", Order: 1, TargetGroupArn: ids.TargetGroup,
          ForwardConfig: {
            TargetGroups: [{ TargetGroupArn: ids.TargetGroup, Weight: 1 }], TargetGroupStickinessConfig: { Enabled: false },
          },
        }],
      },
    ] },
    DescribeTags: { TagDescriptions: [
      { ResourceArn: ids.Alb, Tags: [...tags("alb"), { Key: "dev.eden.operation", Value: operation }] },
      { ResourceArn: ids.TargetGroup, Tags: tags("target-group") },
    ] },
    DescribeTargetGroups: { TargetGroups: [{
      TargetGroupArn: ids.TargetGroup, TargetGroupName: names.targetGroup, VpcId: config.vpc, LoadBalancerArns: [ids.Alb],
      TargetType: "ip", IpAddressType: "ipv4", Protocol: "HTTP", ProtocolVersion: "HTTP1", Port: 8080,
      HealthCheckEnabled: true, HealthCheckProtocol: "HTTP", HealthCheckPort: "traffic-port", HealthCheckPath: "/eve/v1/health",
      HealthCheckIntervalSeconds: 10, HealthCheckTimeoutSeconds: 5, HealthyThresholdCount: 2, UnhealthyThresholdCount: 2,
      Matcher: { HttpCode: "200" },
    }] },
    DescribeTargetGroupAttributes: { Attributes: kv({
      "deregistration_delay.timeout_seconds": "15", "slow_start.duration_seconds": "0", "stickiness.enabled": "false",
      "stickiness.type": "lb_cookie", "stickiness.lb_cookie.duration_seconds": "86400", "load_balancing.algorithm.type": "round_robin",
    }) },
    DescribeTargetHealth: { TargetHealthDescriptions: serving ? [{
      Target: { Id: taskIp, Port: 8080 }, TargetHealth: { State: "healthy", Description: "raw-remote-canary" },
    }] : [] },
    DescribeNetworkInterfaces: { NetworkInterfaces: [
      albEni(nativeId("eni-aaaa1111"), "10.0.1.8", config.subnets[0]), albEni(nativeId("eni-bbbb1111"), "10.0.2.8", config.subnets[1]),
      baseEni(mountA.NetworkInterfaceId, mountA.IpAddress, mountA.SubnetId, ids.EfsSecurityGroup),
      baseEni(mountB.NetworkInterfaceId, mountB.IpAddress, mountB.SubnetId, ids.EfsSecurityGroup),
      ...(serving ? [taskInterface(taskEni, taskIp)] : []),
    ] },
  } satisfies Record<string, AwsData>;
  const read: AwsRead = async (action, input) => {
    if (action === "DescribeSecurityGroups" && input.Filters !== undefined) {
      const name = (input.Filters as AwsData[])[0]?.Name;
      if (name === "ip-permission.group-id") return responses.ingress;
      if (name === "egress.ip-permission.group-id") return responses.egress;
      throw new Error("Unexpected reverse security group filter");
    }
    if (action === "DescribeMountTargets" && input.Marker === "next-mount") return responses.secondMount;
    if (action === "DescribeListenerCertificates" && input.Marker === "next-cert") return responses.secondCertificate;
    const reply = responses[action as keyof typeof responses];
    if (reply === undefined) throw new Error("Unexpected AWS read");
    return reply;
  };
  return { stack, template, members, read, responses, ids, arn, elbArn, albPath, albDns, taskEni, taskIp, taskInterface, taskRoleArn, created, albEni };
}

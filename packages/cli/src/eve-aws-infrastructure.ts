import { isIPv4 } from "node:net";

import {
  awsBirth, awsCanonical, awsConfiguration, notSettled, object, ownership, pages, rows as awsRows, unconfirmedRead, type AwsData, type AwsEvidenceCheck, type AwsRead,
  withAwsEvidence,
} from "./eve-aws-api.js";
import { awsPartition } from "./eve-aws-config.js";
import { AWS_UUID, awsFailure } from "./eve-aws-contract.js";
import { awsArn, sameTags, tagMap, type AwsStack } from "./eve-aws-stack.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import type { AwsCfnTemplate, AwsStackInput } from "./eve-aws-template.js";

const SG = /^sg-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const SG_RULE = /^sgr-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const ENI = /^eni-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const VPC = /^vpc-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const ELB_ID = /^[a-f0-9]{16}$/u;

const ALB_DEFAULTS = {
  "access_logs.s3.enabled": "false", "access_logs.s3.bucket": "", "access_logs.s3.prefix": "",
  "connection_logs.s3.enabled": "false", "connection_logs.s3.bucket": "", "connection_logs.s3.prefix": "",
  "health_check_logs.s3.enabled": "false", "health_check_logs.s3.bucket": "", "health_check_logs.s3.prefix": "",
  "client_keep_alive.seconds": "3600", "idle_timeout.timeout_seconds": "60", "deletion_protection.enabled": "false",
  "load_balancing.cross_zone.enabled": "true", "ipv6.deny_all_igw_traffic": "false", "zonal_shift.config.enabled": "false",
  "routing.http2.enabled": "true", "routing.http.desync_mitigation_mode": "defensive",
  "routing.http.drop_invalid_header_fields.enabled": "false", "routing.http.preserve_host_header.enabled": "false",
  "routing.http.x_amzn_tls_version_and_cipher_suite.enabled": "false", "routing.http.x_amzn_tls_kx.enabled": "false",
  "routing.http.xff_client_port.enabled": "false", "routing.http.xff_header_processing.mode": "append",
  "waf.fail_open.enabled": "false",
};
const TARGET_DEFAULTS = {
  "deregistration_delay.timeout_seconds": "300", "slow_start.duration_seconds": "0",
  "stickiness.enabled": "false", "stickiness.type": "lb_cookie", "stickiness.lb_cookie.duration_seconds": "86400",
  "stickiness.app_cookie.cookie_name": "", "stickiness.app_cookie.duration_seconds": "86400",
  "load_balancing.algorithm.type": "round_robin", "load_balancing.algorithm.anomaly_mitigation": "off",
  "load_balancing.cross_zone.enabled": "use_load_balancer_configuration",
  "target_group_health.dns_failover.minimum_healthy_targets.count": "1",
  "target_group_health.dns_failover.minimum_healthy_targets.percentage": "off",
  "target_group_health.unhealthy_state_routing.minimum_healthy_targets.count": "1",
  "target_group_health.unhealthy_state_routing.minimum_healthy_targets.percentage": "off",
};

function drift(what: string): never {
  throw awsFailure("EVE_AWS_DRIFT", `The native AWS ${what} does not match the committed template.`);
}

function inconsistent(what: string): never {
  return ownership(`AWS did not prove the exact ${what} for this stack.`);
}

function text(value: unknown, what: string, pattern?: RegExp): string {
  if (typeof value !== "string" || value.length === 0 || (pattern !== undefined && !pattern.test(value))) inconsistent(what);
  return value;
}

function record(value: unknown, what: string): AwsData {
  return object(value) ?? inconsistent(what);
}

function rows(value: unknown, optional = false): readonly AwsData[] {
  return Array.from(awsRows(value, optional), (row) => record(row, "native inventory row"));
}

function strings(value: unknown, what: string, optional = false): string[] {
  if (value === undefined && optional) return [];
  if (!Array.isArray(value)) inconsistent(what);
  const values = Array.from(value, (entry: unknown) => text(entry, what));
  if (values.length !== new Set(values).size) inconsistent(what);
  return values.sort();
}

function canonical(value: unknown): string {
  try {
    return awsCanonical(value);
  } catch {
    return inconsistent("native configuration shape");
  }
}

function equal(actual: unknown, expected: unknown, what: string): void {
  if (canonical(actual) !== canonical(expected)) drift(what);
}

function fields(actual: AwsData, expected: AwsData, keys: readonly string[], what: string): void {
  for (const key of keys) equal(actual[key], expected[key], what);
}

function index(list: readonly AwsData[], key: string, what: string, pattern?: RegExp): Map<string, AwsData> {
  const result = new Map<string, AwsData>();
  for (const row of list) {
    const id = text(row?.[key], what, pattern);
    if (result.has(id)) inconsistent(what);
    result.set(id, row);
  }
  return result;
}

function inventory<T>(found: ReadonlyMap<string, T>, wanted: readonly string[], what: string): void {
  if (wanted.some((id) => !found.has(id))) inconsistent(what);
  if (wanted.length !== found.size) drift(what);
}

function exact(list: readonly AwsData[], field: string, id: string, what: string): AwsData {
  const row = list[0];
  if (list.length !== 1 || row === undefined || row[field] !== id) inconsistent(what);
  return row;
}

function childPath(id: unknown, prefix: string, what: string): string {
  if (typeof id !== "string" || !id.startsWith(prefix) || !ELB_ID.test(id.slice(prefix.length))) inconsistent(what);
  return id.slice(prefix.length);
}

function tagged(actual: Readonly<Record<string, string>>, desired: unknown, what: string): Readonly<Record<string, string>> {
  const expected = tagMap(rows(desired));
  if (!sameTags(actual, expected) || Object.keys(actual).some((key) => key.startsWith("dev.eden.") && !Object.hasOwn(expected, key))) {
    inconsistent(`${what} ownership tags`);
  }
  return expected;
}

function attributes(
  response: AwsData, defaults: Readonly<Record<string, string>>, required: readonly string[], overrides: unknown, what: string,
): Readonly<Record<string, string>> {
  const explicit = tagMap(overrides);
  const expected = { ...defaults, ...explicit };
  const actual = tagMap(rows(response.Attributes));
  if ([...required, ...Object.keys(explicit)].some((key) => !Object.hasOwn(actual, key))) inconsistent(what);
  if (Object.entries(actual).some(([key, value]) => !Object.hasOwn(expected, key) || expected[key] !== value)) drift(what);
  return expected;
}

function infrastructure(
  input: AwsStackInput, stack: AwsStack, template: AwsCfnTemplate, members: Readonly<Record<string, AwsNativeIdentity>>, read: AwsRead,
) {
  const resources: AwsNativeIdentity[] = [];
  const { config } = input;
  function member(logicalId: string, kind: AwsNativeIdentity["kind"]) {
    const wanted = template.Resources[logicalId];
    const identity = members[logicalId];
    if (wanted?.Type !== kind || identity?.kind !== kind || identity.logicalId !== logicalId) inconsistent("CloudFormation member");
    return { identity, properties: record(wanted.Properties, "CloudFormation properties") };
  }
  const role = member("TaskRole", "AWS::IAM::Role");
  if (role.identity.id !== role.properties.RoleName) inconsistent("task role name");
  const taskRoleArn = awsArn(config, "iam", `role/${text(role.properties.RoleName, "task role name")}`);
  function output(key: string, value: string): void {
    if (stack.outputs[key] !== value) inconsistent("CloudFormation output binding");
  }
  output("TaskRoleArn", taskRoleArn);
  function resolve(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(resolve);
    const part = object(value);
    if (part === undefined) return value;
    if (Object.hasOwn(part, "Ref")) {
      const key = text(part.Ref, "CloudFormation reference");
      return key === "OperationNonce" ? stack.nonce : text(members[key]?.id, "CloudFormation reference");
    }
    if (Object.hasOwn(part, "Fn::GetAtt")) {
      if (awsCanonical(part["Fn::GetAtt"]) !== '["TaskRole","Arn"]') inconsistent("CloudFormation attribute");
      return taskRoleArn;
    }
    return Object.fromEntries(Object.entries(part).map(([key, item]) => [key, resolve(item)]));
  }
  function resource(logicalId: string, kind: AwsNativeIdentity["kind"]) {
    const { identity, properties } = member(logicalId, kind);
    return { identity, props: record(resolve(properties), "CloudFormation properties"), id: identity.id };
  }
  function pin(
    { logicalId, kind, id, parentId: priorParent, birth: priorBirth, configuration: priorConfiguration }: AwsNativeIdentity,
    projection: unknown, parentId?: string, birth?: { readonly createdAt: string },
  ): void {
    if ((priorParent !== undefined && priorParent !== parentId) ||
        (priorBirth !== undefined && awsCanonical(priorBirth) !== awsCanonical(birth))) inconsistent("native parent or creation time");
    const configuration = awsConfiguration(projection);
    if (priorConfiguration !== undefined && priorConfiguration !== configuration) drift(`${logicalId} configuration`);
    resources.push({ logicalId, kind, id, configuration, ...(parentId === undefined ? {} : { parentId }), ...(birth === undefined ? {} : { birth }) });
  }
  async function response(action: string, request: Readonly<AwsData>): Promise<AwsData> {
    let result: unknown;
    try {
      result = await read(action, request);
    } catch (error: unknown) {
      const code = object(error)?.code;
      if (code === "EVE_AWS_SCOPE_MISMATCH" || code === "EVE_AWS_ACCESS_FAILED") {
        throw awsFailure(code, "The selected AWS identity could not be used to read the exact stack resources.");
      }
      return unconfirmedRead(`AWS did not prove the exact ${action} for this stack.`, error, action);
    }
    return record(result, action);
  }
  async function single(action: string, request: Readonly<AwsData>): Promise<AwsData> {
    const result = await response(action, request);
    if (["NextToken", "nextToken", "NextMarker"].some((key) => result[key] !== undefined) ||
        (result.IsTruncated !== undefined && result.IsTruncated !== false)) inconsistent(action);
    return result;
  }
  function list(
    action: string, request: Readonly<AwsData>, key: string, requestToken = "NextToken", responseToken = requestToken,
  ): Promise<readonly AwsData[]> {
    return pages(async (pageAction, pageRequest) => {
      const result = await response(pageAction, pageRequest);
      if (["NextToken", "nextToken", "NextMarker"].some((token) => token !== responseToken && result[token] !== undefined) ||
          (result.IsTruncated !== undefined && typeof result.IsTruncated !== "boolean") ||
          (requestToken === "Marker" && result.Marker !== undefined && result.Marker !== pageRequest.Marker) ||
          (result.IsTruncated === false && result[responseToken] !== undefined && result[responseToken] !== "")) inconsistent(action);
      return result;
    }, action, request, key, requestToken, responseToken);
  }
  return { config, resources, resource, pin, output, list, single };
}

type Infrastructure = ReturnType<typeof infrastructure>;

function desiredRule(rule: AwsData) {
  return {
    protocol: rule.IpProtocol, from: rule.FromPort, to: rule.ToPort, description: rule.Description ?? "",
    ipv4: rule.CidrIp, ipv6: rule.CidrIpv6, prefix: rule.SourcePrefixListId ?? rule.DestinationPrefixListId,
    peer: rule.SourceSecurityGroupId ?? rule.DestinationSecurityGroupId,
  };
}

function sorted<T>(values: readonly T[]): T[] {
  return values.map((value) => ({ value, key: canonical(value) }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .map(({ value }) => value);
}

async function verifyGroups(ctx: Infrastructure) {
  const { config } = ctx;
  const alb = ctx.resource("AlbSecurityGroup", "AWS::EC2::SecurityGroup");
  const task = ctx.resource("TaskSecurityGroup", "AWS::EC2::SecurityGroup");
  const efs = ctx.resource("EfsSecurityGroup", "AWS::EC2::SecurityGroup");
  const ingress = ctx.resource("TaskIngress", "AWS::EC2::SecurityGroupIngress");
  const groups = [alb, task, efs];
  const ids = groups.map(({ id }) => text(id, "security group ID", SG));
  const owned = new Set(ids);
  if (owned.size !== groups.length || ingress.props.GroupId !== task.id) inconsistent("security group bindings");
  text(ingress.id, "security group ingress ID", SG_RULE);
  ctx.output("TaskSecurityGroupId", task.id);
  const expectedRules = groups.flatMap(({ id, props }) => [
    ...rows(props.SecurityGroupIngress, true).map((rule) => ({ group: id, egress: false, ...desiredRule(rule) })),
    ...rows(props.SecurityGroupEgress, true).map((rule) => ({ group: id, egress: true, ...desiredRule(rule) })),
    ...(id === task.id ? [{ group: id, egress: false, ...desiredRule(ingress.props) }] : []),
  ]);
  const directions = [
    { name: "ip-permission.group-id", field: "IpPermissions", egress: false },
    { name: "egress.ip-permission.group-id", field: "IpPermissionsEgress", egress: true },
  ] as const;
  const [groupRows, ruleRows, crossVpc, ...reverse] = await Promise.all([
    ctx.list("DescribeSecurityGroups", { GroupIds: ids }, "SecurityGroups"),
    ctx.list("DescribeSecurityGroupRules", { Filters: [{ Name: "group-id", Values: ids }] }, "SecurityGroupRules"),
    ctx.single("DescribeSecurityGroupReferences", { GroupId: ids }),
    ...directions.map(({ name }) => ctx.list("DescribeSecurityGroups", { Filters: [{ Name: name, Values: ids }] }, "SecurityGroups")),
  ]);
  const references = rows(crossVpc.SecurityGroupReferenceSet);
  if (references.some((row) => typeof row.GroupId !== "string" || !owned.has(row.GroupId))) {
    inconsistent("cross-VPC security group reference scope");
  }
  if (references.length !== 0) drift("cross-VPC security group references");
  const byGroup = index(groupRows, "GroupId", "security group inventory", SG);
  if (byGroup.size !== ids.length || ids.some((id) => !byGroup.has(id))) inconsistent("security group inventory");
  const byRule = index(ruleRows, "SecurityGroupRuleId", "security group rules", SG_RULE);
  const ingressRow = byRule.get(ingress.id);
  if (ingressRow?.GroupId !== task.id || ingressRow.IsEgress !== false) inconsistent("task ingress identity");
  const actualRules = [...byRule].map(([id, row]) => {
    const { GroupId: group, GroupOwnerId, IsEgress: egress, IpProtocol: protocol } = row;
    if (typeof group !== "string" || !owned.has(group) || GroupOwnerId !== config.account ||
        typeof egress !== "boolean" || typeof protocol !== "string") inconsistent("security group rule parent");
    const peer = row.ReferencedGroupInfo === undefined ? undefined : record(row.ReferencedGroupInfo, "referenced security group");
    if (peer !== undefined && (peer.UserId !== config.account || (peer.VpcId !== undefined && peer.VpcId !== config.vpc) ||
        peer.VpcPeeringConnectionId !== undefined || peer.PeeringStatus !== undefined)) drift("security group rule peer");
    const selectors = [row.CidrIpv4, row.CidrIpv6, row.PrefixListId, peer?.GroupId].filter((value) => value !== undefined);
    if (selectors.length !== 1 || typeof selectors[0] !== "string" || (peer !== undefined && typeof peer.GroupId !== "string")) {
      inconsistent("security group rule selector");
    }
    const normalizePort = (port: unknown) => protocol === "-1" && (port === undefined || port === -1) ? undefined : port;
    return { id, rule: {
      group, egress, protocol, from: normalizePort(row.FromPort), to: normalizePort(row.ToPort), description: row.Description ?? "",
      ipv4: row.CidrIpv4, ipv6: row.CidrIpv6, prefix: row.PrefixListId, peer: peer?.GroupId,
    } };
  });
  equal(sorted(actualRules.map(({ rule }) => rule)), sorted(expectedRules), "security group rules");
  const taskIngress = actualRules.find(({ id }) => id === ingress.id)?.rule ?? inconsistent("task ingress rule");
  equal(taskIngress, { group: task.id, egress: false, ...desiredRule(ingress.props) }, "task ingress rule");
  for (const [i, { field, egress }] of directions.entries()) {
    const referencing = index(reverse[i]!, "GroupId", "reverse security group inventory", SG);
    const expected = expectedRules.filter((rule) => rule.egress === egress && typeof rule.peer === "string");
    const observed = [...referencing].flatMap(([group, row]) => {
      text(row.VpcId, "reverse security group VPC", VPC);
      text(row.OwnerId, "reverse security group owner", /^\d{12}$/u);
      if (owned.has(group) && (row.OwnerId !== config.account || row.VpcId !== config.vpc)) inconsistent("reverse security group owner and VPC");
      const peers = rows(row[field]).flatMap((permission) => rows(permission.UserIdGroupPairs, true)
        .filter((pair) => owned.has(text(pair.GroupId, "security group reference", SG)))
        .map((pair) => {
          if (pair.UserId !== undefined && pair.UserId !== config.account) inconsistent("reverse security group reference owner");
          return { group, peer: pair.GroupId, protocol: permission.IpProtocol, from: permission.FromPort, to: permission.ToPort };
        }));
      if (peers.length === 0) inconsistent("reverse security group reference");
      return peers;
    });
    if (expected.some(({ group }) => !referencing.has(group))) inconsistent("reverse security group inventory");
    equal(sorted(observed), sorted(expected.map(({ group, peer, protocol, from, to }) => ({ group, peer, protocol, from, to }))), "reverse security group references");
  }
  for (const { id, identity, props } of groups) {
    const group = byGroup.get(id)!;
    if (group.OwnerId !== config.account || group.VpcId !== config.vpc) inconsistent("security group owner and VPC");
    fields(group, props, ["VpcId", "GroupName"], "security group properties");
    equal(group.Description, props.GroupDescription, "security group description");
    ctx.pin(identity, {
      name: props.GroupName, description: props.GroupDescription,
      tags: tagged(tagMap(rows(group.Tags)), props.Tags, "security group"),
      rules: sorted(actualRules.filter(({ rule }) => rule.group === id)),
    }, config.vpc);
  }
  ctx.pin(ingress.identity, taskIngress, task.id);
  return { alb: alb.id, task: task.id, efs: efs.id, ids };
}

function policy(value: unknown): AwsData {
  const document = record(value, "EFS file system policy");
  const statements = rows(document.Statement).map((statement) => ({
    ...statement,
    Action: strings(typeof statement.Action === "string" ? [statement.Action] : statement.Action, "EFS policy actions"),
  }));
  return { ...document, Statement: sorted(statements) };
}

async function verifyStorage(ctx: Infrastructure) {
  const { config } = ctx;
  const fs = ctx.resource("FileSystem", "AWS::EFS::FileSystem");
  const ap = ctx.resource("AccessPoint", "AWS::EFS::AccessPoint");
  const mounts = ["MountA", "MountB"].map((logicalId) => ctx.resource(logicalId, "AWS::EFS::MountTarget"));
  text(fs.id, "EFS file system ID", /^fs-[a-f0-9]{8,40}$/u);
  text(ap.id, "EFS access point ID", /^fsap-[a-f0-9]{8,40}$/u);
  const mountIds = mounts.map(({ id }) => text(id, "EFS mount target ID", /^fsmt-[a-f0-9]{8,40}$/u));
  if (new Set(mountIds).size !== mounts.length || ap.props.FileSystemId !== fs.id ||
      mounts.some(({ props }) => props.FileSystemId !== fs.id)) inconsistent("EFS template bindings");
  ctx.output("FileSystemId", fs.id);
  ctx.output("AccessPointId", ap.id);
  const key = { FileSystemId: fs.id };
  const [systems, policyResult, accessPoints, mountTargets] = await Promise.all([
    ctx.list("DescribeFileSystems", key, "FileSystems", "Marker", "NextMarker"),
    ctx.single("DescribeFileSystemPolicy", key),
    ctx.list("DescribeAccessPoints", key, "AccessPoints"),
    ctx.list("DescribeMountTargets", key, "MountTargets", "Marker", "NextMarker"),
  ]);
  const fileSystem = exact(systems, "FileSystemId", fs.id, "EFS file system ID");
  if (fileSystem.OwnerId !== config.account || policyResult.FileSystemId !== fs.id || (fileSystem.FileSystemArn !== undefined &&
      fileSystem.FileSystemArn !== awsArn(config, "elasticfilesystem", `file-system/${fs.id}`))) inconsistent("EFS file system account and policy ID");
  let document: unknown;
  try {
    if (typeof policyResult.Policy !== "string" || Buffer.byteLength(policyResult.Policy) > 20_000) inconsistent("EFS policy document");
    document = JSON.parse(policyResult.Policy) as unknown;
  } catch {
    inconsistent("EFS policy document");
  }
  const expectedPolicy = policy(fs.props.FileSystemPolicy);
  equal(policy(document), expectedPolicy, "EFS file system policy");
  fields(fileSystem, fs.props, ["Encrypted", "PerformanceMode", "ThroughputMode", "AvailabilityZoneName", "ProvisionedThroughputInMibps"], "EFS file system properties");
  equal(fileSystem.AvailabilityZoneId, undefined, "EFS Regional availability");
  const protection = fileSystem.FileSystemProtection === undefined ? {} : record(fileSystem.FileSystemProtection, "EFS protection");
  equal(protection.ReplicationOverwriteProtection ?? "ENABLED", "ENABLED", "EFS replication protection");
  const kmsKey = fileSystem.KmsKeyId;
  if (kmsKey !== undefined) {
    const prefix = awsArn(config, "kms", "key/");
    const value = text(kmsKey, "EFS encryption key");
    const id = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    if (!AWS_UUID.test(id) && !/^mrk-[a-f0-9]{32}$/u.test(id) &&
        !["alias/aws/elasticfilesystem", awsArn(config, "kms", "alias/aws/elasticfilesystem")].includes(value)) inconsistent("EFS encryption key");
  }
  equal(fileSystem.LifeCycleState, "available", "EFS file system state");

  const points = index(accessPoints, "AccessPointId", "EFS access points", /^fsap-[a-f0-9]{8,40}$/u);
  if (accessPoints.some((row) => row.FileSystemId !== fs.id || row.OwnerId !== config.account)) inconsistent("EFS access point parents");
  inventory(points, [ap.id], "EFS access points");
  const point = points.get(ap.id)!;
  if (point.AccessPointArn !== awsArn(config, "elasticfilesystem", `access-point/${ap.id}`)) inconsistent("EFS access point ARN");
  equal(point.LifeCycleState, "available", "EFS access point state");
  const user = record(ap.props.PosixUser, "expected EFS POSIX identity");
  const root = record(ap.props.RootDirectory, "expected EFS root directory");
  const create = record(root.CreationInfo, "expected EFS root creation");
  const expectedPoint = {
    PosixUser: { Uid: Number(user.Uid), Gid: Number(user.Gid), SecondaryGids: strings(user.SecondaryGids, "expected EFS secondary groups", true).map(Number) },
    RootDirectory: { Path: root.Path, CreationInfo: { OwnerUid: Number(create.OwnerUid), OwnerGid: Number(create.OwnerGid), Permissions: create.Permissions } },
  };
  const posix = record(point.PosixUser, "EFS POSIX identity");
  equal({ PosixUser: { ...posix, SecondaryGids: posix.SecondaryGids ?? [] }, RootDirectory: point.RootDirectory }, expectedPoint, "EFS access point configuration");
  ctx.pin(ap.identity, { ...expectedPoint, tags: tagged(tagMap(rows(point.Tags)), ap.props.AccessPointTags, "EFS access point") }, fs.id);

  const foundMounts = index(mountTargets, "MountTargetId", "EFS mount targets", /^fsmt-[a-f0-9]{8,40}$/u);
  if (mountTargets.some((row) => row.FileSystemId !== fs.id || row.VpcId !== config.vpc ||
      (row.OwnerId !== undefined && row.OwnerId !== config.account)) || fileSystem.NumberOfMountTargets !== foundMounts.size) {
    inconsistent("EFS mount target parents and inventory");
  }
  inventory(foundMounts, mountIds, "EFS mount targets");
  const members = await Promise.all(mounts.map(async ({ id, identity, props }) => {
    const mount = foundMounts.get(id)!;
    const subnet = text(mount.SubnetId, "EFS mount target subnet");
    const eni = text(mount.NetworkInterfaceId, "EFS mount target ENI", ENI);
    const ip = text(mount.IpAddress, "EFS mount target IPv4 address");
    if (!isIPv4(ip)) inconsistent("EFS mount target IPv4 address");
    equal([subnet, mount.LifeCycleState, mount.Ipv6Address], [props.SubnetId, "available", undefined], "EFS mount target properties");
    const groups = strings(props.SecurityGroups, "expected EFS mount target security groups");
    const answer = await ctx.single("DescribeMountTargetSecurityGroups", { MountTargetId: id });
    if (answer.MountTargetId !== undefined && answer.MountTargetId !== id) inconsistent("EFS mount target security group parent");
    equal(strings(answer.SecurityGroups, "EFS mount target security groups"), groups, "EFS mount target security groups");
    ctx.pin(identity, { subnet, eni, ip, groups }, fs.id);
    return { eni, ip, subnet, groups };
  }));
  if (new Set(members.map(({ eni }) => eni)).size !== mounts.length) inconsistent("unique EFS mount target ENIs");
  ctx.pin(fs.identity, {
    encrypted: fs.props.Encrypted, performanceMode: fs.props.PerformanceMode, throughputMode: fs.props.ThroughputMode,
    regional: true, provisionedThroughputInMibps: fs.props.ProvisionedThroughputInMibps,
    replicationOverwriteProtection: "ENABLED", kmsKey, policy: expectedPolicy,
    tags: tagged(tagMap(rows(fileSystem.Tags)), fs.props.FileSystemTags, "EFS file system"),
  }, undefined, awsBirth(fileSystem.CreationTime));
  return members;
}

async function verifyLog(ctx: Infrastructure): Promise<void> {
  const log = ctx.resource("LogGroup", "AWS::Logs::LogGroup");
  if (log.id !== log.props.LogGroupName) inconsistent("log group name");
  ctx.output("LogGroupName", log.id);
  const arn = awsArn(ctx.config, "logs", `log-group:${log.id}`);
  const result = exact(await ctx.list("DescribeLogGroups", { logGroupIdentifiers: [log.id] }, "logGroups", "nextToken"), "logGroupName", log.id, "log group name");
  if ((result.arn === undefined && result.logGroupArn === undefined) ||
      (result.arn !== undefined && result.arn !== `${arn}:*`) ||
      (result.logGroupArn !== undefined && result.logGroupArn !== arn)) inconsistent("log group ARN");
  const expected = {
    retentionInDays: log.props.RetentionInDays, logGroupClass: log.props.LogGroupClass ?? "STANDARD",
    kmsKeyId: log.props.KmsKeyId, deletionProtectionEnabled: log.props.DeletionProtectionEnabled ?? false,
  };
  equal({
    retentionInDays: result.retentionInDays, logGroupClass: result.logGroupClass ?? "STANDARD",
    kmsKeyId: result.kmsKeyId, deletionProtectionEnabled: result.deletionProtectionEnabled ?? false,
  }, expected, "log group properties");
  if (result.retentionPolicyName !== undefined) drift("log group retention ownership");
  if (result.creationTime !== undefined && (typeof result.creationTime !== "number" ||
      !Number.isSafeInteger(result.creationTime) || result.creationTime < 0)) inconsistent("log group creation time");
  const tagResult = await ctx.single("CloudWatchLogs:ListTagsForResource", { resourceArn: arn });
  const tags = record(tagResult.tags, "log group tags");
  if (Object.values(tags).some((value) => typeof value !== "string")) inconsistent("log group tags");
  ctx.pin(log.identity, { arn, ...expected, tags: tagged(tags as Record<string, string>, log.props.Tags, "log group") },
    undefined, result.creationTime === undefined ? undefined : awsBirth(new Date(result.creationTime as number)));
}

function action(value: unknown, what: string): AwsData {
  const entries = rows(value);
  if (entries.length !== 1) drift(what);
  const entry = entries[0]!;
  if (entry.Order !== undefined && entry.Order !== 1) drift(what);
  return Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "Order"));
}

function fixedAction(actual: unknown, expected: unknown): void {
  const what = "listener default action";
  const response = action(actual, what);
  const expectedAction = action(expected, what);
  equal(response.Type, expectedAction.Type, what);
  const { MessageBody, ...fixed } = record(response.FixedResponseConfig, what);
  equal({ ...response, FixedResponseConfig: { ...fixed, ...(MessageBody === "" || MessageBody === undefined ? {} : { MessageBody }) } },
    expectedAction, what);
}

function forwardAction(actual: unknown, expected: unknown): void {
  const what = "listener rule forward action";
  const response = action(actual, what);
  const desired = action(expected, what);
  const { ForwardConfig: forward, ...primary } = response;
  const destination = desired.TargetGroupArn;
  equal({ ...primary, TargetGroupArn: primary.TargetGroupArn ?? destination }, desired, what);
  if (primary.TargetGroupArn === undefined && forward === undefined) inconsistent("listener rule forwarding target");
  if (forward !== undefined) {
    const { TargetGroups, TargetGroupStickinessConfig, ...other } = record(forward, what);
    const targets = rows(TargetGroups);
    if (targets.length !== 1) drift(what);
    const { TargetGroupArn, Weight, ...extras } = targets[0]!;
    const stickiness = TargetGroupStickinessConfig === undefined ? {} : record(TargetGroupStickinessConfig, what);
    const { Enabled, DurationSeconds, ...extraStickiness } = stickiness;
    equal([other, extras, extraStickiness, TargetGroupArn, Weight ?? 1, Enabled ?? false],
      [{}, {}, {}, destination, 1, false], what);
    if (DurationSeconds !== undefined && DurationSeconds !== 0 && DurationSeconds !== 3600) drift(what);
  }
}

function conditions(value: unknown): AwsData[] {
  return sorted(rows(value).map((condition) => {
    const { Field, Values, RegexValues, ...other } = condition;
    const key = Field === "host-header" ? "HostHeaderConfig" : Field === "path-pattern" ? "PathPatternConfig" : undefined;
    if (key === undefined) drift("listener rule conditions");
    const config = other[key] === undefined ? {} : record(other[key], "listener rule condition");
    const { Values: configured, RegexValues: configuredRegex, ...extras } = config;
    if (Object.keys(other).some((name) => name !== key) || Object.keys(extras).length !== 0 ||
        strings(RegexValues, "listener rule regular expressions", true).length !== 0 ||
        strings(configuredRegex, "listener rule regular expressions", true).length !== 0) drift("listener rule conditions");
    const values = strings(configured ?? Values, "listener rule condition values");
    if (configured !== undefined && Values !== undefined && awsCanonical(values) !== awsCanonical(strings(Values, "listener rule condition values"))) {
      inconsistent("listener rule condition values");
    }
    return { Field, Values: values };
  }));
}

const DNS_SUFFIX: Readonly<Record<string, string>> = {
  "aws-cn": "amazonaws.com.cn", "aws-iso": "c2s.ic.gov", "aws-iso-b": "sc2s.sgov.gov",
  "aws-iso-e": "cloud.adc-e.uk", "aws-iso-f": "csp.hci.ic.gov", "aws-eusc": "amazonaws.eu",
};

async function verifyLoadBalancer(ctx: Infrastructure) {
  const { config } = ctx;
  const alb = ctx.resource("Alb", "AWS::ElasticLoadBalancingV2::LoadBalancer");
  const listener = ctx.resource("Listener", "AWS::ElasticLoadBalancingV2::Listener");
  const route = ctx.resource("Route", "AWS::ElasticLoadBalancingV2::ListenerRule");
  const target = ctx.resource("TargetGroup", "AWS::ElasticLoadBalancingV2::TargetGroup");
  const name = text(alb.props.Name, "load balancer name");
  const elb = (part: string) => awsArn(config, "elasticloadbalancing", part);
  const albPath = `app/${name}/${childPath(alb.id, elb(`loadbalancer/app/${name}/`), "load balancer ARN")}`;
  const listenerPath = `${albPath}/${childPath(listener.id, elb(`listener/${albPath}/`), "listener ARN")}`;
  const rulePrefix = elb(`listener-rule/${listenerPath}/`);
  childPath(route.id, rulePrefix, "listener rule ARN");
  childPath(target.id, elb(`targetgroup/${text(target.props.Name, "target group name")}/`), "target group ARN");
  if (listener.props.LoadBalancerArn !== alb.id || route.props.ListenerArn !== listener.id) inconsistent("listener template parents");
  ctx.output("TargetGroupArn", target.id);
  const elbList = (request: string, input: AwsData, key: string) => ctx.list(request, input, key, "Marker", "NextMarker");
  const [lbs, targetGroups, listeners, rules, certificates, tags, lbAttributes, tgAttributes] = await Promise.all([
    elbList("DescribeLoadBalancers", { LoadBalancerArns: [alb.id] }, "LoadBalancers"),
    elbList("DescribeTargetGroups", { LoadBalancerArn: alb.id }, "TargetGroups"),
    elbList("DescribeListeners", { LoadBalancerArn: alb.id }, "Listeners"),
    elbList("DescribeRules", { ListenerArn: listener.id }, "Rules"),
    elbList("DescribeListenerCertificates", { ListenerArn: listener.id }, "Certificates"),
    ctx.single("DescribeTags", { ResourceArns: [alb.id, target.id] }),
    ctx.single("DescribeLoadBalancerAttributes", { LoadBalancerArn: alb.id }),
    ctx.single("DescribeTargetGroupAttributes", { TargetGroupArn: target.id }),
  ]);
  const lb = exact(lbs, "LoadBalancerArn", alb.id, "load balancer ARN");
  if (lb.VpcId !== config.vpc) inconsistent("load balancer VPC");
  equal(lb.LoadBalancerName, name, "load balancer name");
  fields(lb, alb.props, ["Scheme", "Type", "IpAddressType"], "load balancer properties");
  equal(record(lb.State, "load balancer state").Code, "active", "load balancer state");
  equal(lb.EnablePrefixForIpv6SourceNat ?? "off", "off", "load balancer IPv6 source NAT");
  if (lb.IpamPools !== undefined && Object.keys(record(lb.IpamPools, "load balancer IPAM pools")).length !== 0) drift("load balancer IPAM pools");
  const subnets = strings(alb.props.Subnets, "expected load balancer subnets");
  const zones = index(rows(lb.AvailabilityZones), "SubnetId", "load balancer subnets");
  equal([...zones.keys()].sort(), subnets, "load balancer subnets");
  const zoneNames = strings([...zones.values()].map((zone) => zone.ZoneName), "load balancer availability zones");
  const zoneBySubnet = Object.fromEntries([...zones].map(([subnet, zone]) => [subnet, zone.ZoneName]));
  for (const zone of zones.values()) {
    if (zone.OutpostId !== undefined || rows(zone.LoadBalancerAddresses, true).length !== 0 ||
        strings(zone.SourceNatIpv6Prefixes, "load balancer source IPv6 prefixes", true).length !== 0) drift("load balancer subnet configuration");
  }
  const groups = strings(alb.props.SecurityGroups, "expected load balancer security groups");
  equal(strings(lb.SecurityGroups, "load balancer security groups"), groups, "load balancer security groups");
  const dns = text(lb.DNSName, "load balancer DNS name");
  const [label, ...domain] = dns.split(".");
  const suffix = DNS_SUFFIX[awsPartition(config.region)] ?? "amazonaws.com";
  if (!label?.startsWith(`${name}-`) || !/^[a-f0-9]{1,32}$/u.test(label.slice(name.length + 1)) ||
      ![`elb.${config.region}.${suffix}`, `${config.region}.elb.${suffix}`].includes(domain.join("."))) inconsistent("load balancer DNS name");
  ctx.output("AlbDnsName", dns);
  const byTag = index(rows(tags.TagDescriptions), "ResourceArn", "load balancer tag inventory");
  if (byTag.size !== 2 || !byTag.has(alb.id) || !byTag.has(target.id)) inconsistent("load balancer tag resource ARNs");
  if ((lbAttributes.LoadBalancerArn !== undefined && lbAttributes.LoadBalancerArn !== alb.id) ||
      (tgAttributes.TargetGroupArn !== undefined && tgAttributes.TargetGroupArn !== target.id)) inconsistent("load balancer attribute resource ARNs");
  const albTags = tagged(tagMap(rows(byTag.get(alb.id)!.Tags)), alb.props.Tags, "load balancer");
  const stableTags = Object.fromEntries(Object.entries(albTags).filter(([key]) => key !== "dev.eden.operation"));
  ctx.pin(alb.identity, {
    name, scheme: alb.props.Scheme, type: alb.props.Type, ipAddressType: alb.props.IpAddressType,
    dns, zoneBySubnet, groups, tags: stableTags, ipv6SourceNat: "off",
    attributes: attributes(lbAttributes, ALB_DEFAULTS, [
      "access_logs.s3.enabled", "access_logs.s3.bucket", "access_logs.s3.prefix",
      "deletion_protection.enabled", "routing.http2.enabled",
    ], alb.props.LoadBalancerAttributes, "load balancer attributes"),
  }, config.vpc, lb.CreatedTime === undefined ? undefined : awsBirth(lb.CreatedTime));

  const byListener = index(listeners, "ListenerArn", "load balancer listeners");
  for (const [arn, row] of byListener) {
    childPath(arn, elb(`listener/${albPath}/`), "listener parent ARN");
    if (row.LoadBalancerArn !== alb.id) inconsistent("listener load balancer ARN");
  }
  inventory(byListener, [listener.id], "load balancer listeners");
  const current = byListener.get(listener.id)!;
  fields(current, listener.props, ["Port", "Protocol", "SslPolicy"], "listener properties");
  if (strings(current.AlpnPolicy, "listener ALPN policy", true).length !== 0) drift("listener ALPN policy");
  const authentication = current.MutualAuthentication === undefined ? {} : record(current.MutualAuthentication, "listener mutual authentication");
  const { Mode, IgnoreClientCertificateExpiry, AdvertiseTrustStoreCaNames, ...authenticationExtras } = authentication;
  equal([Mode ?? "off", IgnoreClientCertificateExpiry ?? false, AdvertiseTrustStoreCaNames ?? "off", authenticationExtras],
    ["off", false, "off", {}], "listener mutual authentication");
  fixedAction(current.DefaultActions, listener.props.DefaultActions);
  const expectedCertificate = exact(rows(listener.props.Certificates), "CertificateArn", config.certificateArn, "template certificate");
  const defaultCertificate = exact(rows(current.Certificates), "CertificateArn", config.certificateArn, "listener default certificate");
  if (defaultCertificate.IsDefault !== undefined && defaultCertificate.IsDefault !== true) inconsistent("listener default certificate flag");
  let isDefault = false;
  let listed = false;
  for (const cert of certificates) {
    if (typeof cert?.IsDefault !== "boolean" || typeof cert.CertificateArn !== "string") inconsistent("listener certificate inventory");
    if (cert.CertificateArn !== config.certificateArn) drift("listener certificates");
    if ((cert.IsDefault && isDefault) || (!cert.IsDefault && listed)) inconsistent("listener certificate inventory");
    if (cert.IsDefault) isDefault = true;
    else listed = true;
  }
  if (!isDefault) inconsistent("listener certificate inventory");

  const byRule = index(rules, "RuleArn", "listener rule inventory");
  const defaults: string[] = [];
  for (const [arn, row] of byRule) {
    childPath(arn, rulePrefix, "listener rule parent ARN");
    if (typeof row.IsDefault !== "boolean") inconsistent("listener rule default flag");
    if (row.IsDefault) defaults.push(arn);
  }
  const defaultRuleId = defaults[0];
  if (defaults.length !== 1 || defaultRuleId === undefined || defaultRuleId === route.id) inconsistent("listener default rule");
  inventory(byRule, [defaultRuleId, route.id], "listener rules");
  const defaultRule = byRule.get(defaultRuleId)!;
  const liveRoute = byRule.get(route.id)!;
  if (defaultRule.Priority !== "default" || rows(defaultRule.Conditions, true).length !== 0 ||
      rows(defaultRule.Transforms, true).length !== 0 || rows(liveRoute.Transforms, true).length !== 0) drift("listener rule conditions or transforms");
  fixedAction(defaultRule.Actions, listener.props.DefaultActions);
  equal(liveRoute.Priority, String(route.props.Priority), "listener rule priority");
  const wantedConditions = conditions(route.props.Conditions);
  equal(conditions(liveRoute.Conditions), wantedConditions, "listener rule conditions");
  forwardAction(liveRoute.Actions, route.props.Actions);
  ctx.pin(listener.identity, {
    port: listener.props.Port, protocol: listener.props.Protocol, sslPolicy: listener.props.SslPolicy, certificate: expectedCertificate.CertificateArn,
    defaultActions: listener.props.DefaultActions, defaultRuleId, mutualAuthentication: "off", alpnPolicy: [],
  }, alb.id);
  ctx.pin(route.identity, { priority: route.props.Priority, conditions: wantedConditions, actions: route.props.Actions }, listener.id);

  const byTarget = index(targetGroups, "TargetGroupArn", "load balancer target group inventory");
  inventory(byTarget, [target.id], "load balancer target groups");
  const group = byTarget.get(target.id)!;
  if (group.VpcId !== config.vpc || !strings(group.LoadBalancerArns, "target group load balancers").includes(alb.id)) inconsistent("target group parent");
  equal(strings(group.LoadBalancerArns, "target group load balancers"), [alb.id], "target group load balancers");
  equal(group.TargetGroupName, target.props.Name, "target group name");
  const tc: AwsData = {
    ...target.props, Tags: undefined, Name: undefined, TargetGroupAttributes: undefined,
    ProtocolVersion: target.props.ProtocolVersion ?? "HTTP1", HealthCheckEnabled: target.props.HealthCheckEnabled ?? true,
    HealthCheckProtocol: target.props.HealthCheckProtocol ?? "HTTP", HealthCheckPort: target.props.HealthCheckPort ?? "traffic-port",
    HealthCheckIntervalSeconds: target.props.HealthCheckIntervalSeconds ?? 30, HealthCheckTimeoutSeconds: target.props.HealthCheckTimeoutSeconds ?? 5,
    HealthyThresholdCount: target.props.HealthyThresholdCount ?? 5, UnhealthyThresholdCount: target.props.UnhealthyThresholdCount ?? 2,
  };
  fields(group, tc, Object.keys(tc).filter((key) => tc[key] !== undefined), "target group properties");
  ctx.pin(target.identity, {
    name: target.props.Name, ...tc, tags: tagged(tagMap(rows(byTag.get(target.id)!.Tags)), target.props.Tags, "target group"),
    attributes: attributes(tgAttributes, TARGET_DEFAULTS, [
      "deregistration_delay.timeout_seconds", "slow_start.duration_seconds", "stickiness.enabled",
      "stickiness.type", "stickiness.lb_cookie.duration_seconds",
    ], target.props.TargetGroupAttributes, "target group attributes"),
  }, alb.id);
  return { dns, albPath, targetId: target.id, targetPort: tc.Port, zoneNames };
}

async function verifyEnis(
  ctx: Infrastructure, groups: Awaited<ReturnType<typeof verifyGroups>>, mounts: Awaited<ReturnType<typeof verifyStorage>>,
  albPath: string, allowedTaskEnis: readonly string[],
) {
  const { config } = ctx;
  const allowed = new Set(allowedTaskEnis.map((id) => text(id, "proved task ENI", ENI)));
  const mountEnis = new Map(mounts.map((mount) => [mount.eni, mount]));
  if (mounts.some(({ eni }) => allowed.has(eni))) inconsistent("distinct task and EFS ENIs");
  const networkInterfaces = await ctx.list("DescribeNetworkInterfaces", {
    Filters: [{ Name: "group-id", Values: groups.ids }], MaxResults: 100,
  }, "NetworkInterfaces");
  const eniRows = index(networkInterfaces, "NetworkInterfaceId", "network interface inventory", ENI);
  const albSubnets = new Set<string>();
  const taskIps = new Set<string>();
  const attachedTaskEnis: string[] = [];
  const reclaimingTaskEnis: string[] = [];
  const attachmentPrefix = awsArn(config, "ecs", "attachment/");
  const taskInterface = (eni: AwsData) => typeof eni.Description === "string" && eni.Description.startsWith(attachmentPrefix);
  const seenIps = new Set<string>();
  let pending = false;
  for (const [id, eni] of eniRows) {
    if (eni.OwnerId !== config.account || eni.VpcId !== config.vpc) inconsistent("network interface owner and VPC");
    const subnet = text(eni.SubnetId, "network interface subnet");
    const ip = text(eni.PrivateIpAddress, "network interface IPv4 address");
    if (!isIPv4(ip) || seenIps.has(ip)) inconsistent("unique network interface IPv4 address");
    seenIps.add(ip);
    const eniGroups = strings(rows(eni.Groups).map((group) => group?.GroupId), "network interface security groups");
    if (!eniGroups.some((group) => groups.ids.includes(group))) inconsistent("network interface security group filter");
    const mount = mountEnis.get(id);
    if (mount !== undefined) {
      if (subnet !== mount.subnet || ip !== mount.ip || eni.Status !== "in-use") inconsistent("EFS mount network interface");
      equal(eniGroups, mount.groups, "EFS mount network interface security groups");
    } else if (allowed.has(id) || taskInterface(eni)) {
      if (!config.subnets.some((expected) => expected === subnet)) drift("task network interface subnet");
      equal(eniGroups, [groups.task, ...(config.dbSecurityGroup === undefined ? [] : [config.dbSecurityGroup])].sort(), "task network interface security groups");
      if (eni.Status !== "in-use" && eni.Status !== "available") inconsistent("task network interface status");
      const suffix = taskInterface(eni) ? (eni.Description as string).slice(attachmentPrefix.length) : "";
      if (eni.RequesterManaged !== true || eni.InterfaceType !== "interface" || !AWS_UUID.test(suffix)) drift("task network interface identity");
      // Fargate keeps a stopped task's interface in the task group for minutes: detached and available first, then in use again
      // with no attachment at all, then gone. EC2's NetworkInterface has no top-level owner; an owner lives inside the
      // attachment. Only an attachment that is not detached can serve a task and holds the drain; a leftover without one is
      // recorded and does not. A detached attachment may still carry its owner (read live on 2026-12-19).
      if (eni.Attachment != null && object(eni.Attachment) === undefined) inconsistent("task network interface attachment");
      const attachment = object(eni.Attachment);
      const holds = attachment !== undefined && attachment.Status !== "detached";
      if (holds && !allowed.has(id)) ownership("An attached task network interface is not proved by an ECS task.");
      (holds ? attachedTaskEnis : reclaimingTaskEnis).push(id);
      taskIps.add(ip);
    } else {
      if (eni.Description !== `ELB ${albPath}` || eni.RequesterManaged !== true || eni.RequesterId !== "amazon-elb" ||
          (eni.InterfaceType !== "interface" && eni.InterfaceType !== "load_balancer")) drift("security group network interface dependencies");
      if (!config.subnets.some((expected) => expected === subnet)) drift("load balancer network interface subnet");
      equal(eniGroups, [groups.alb], "load balancer network interface security groups");
      // CloudFormation reports CREATE_COMPLETE before the load balancer's node interfaces are all created and
      // attached. Exactly one state is still pending: available with no attachment. Anything else must be
      // attached to the load balancer and in use, or it is drift at once as before.
      const attachment = object(eni.Attachment);
      if (attachment === undefined && eni.Status === "available") pending = true;
      else {
        if (attachment?.InstanceOwnerId !== "amazon-elb" || eni.Status !== "in-use") drift("security group network interface dependencies");
        albSubnets.add(subnet);
      }
    }
  }
  if (mounts.some(({ eni }) => !eniRows.has(eni))) inconsistent("EFS and load balancer network interface membership");
  // Only after the whole inventory is validated: a wrong interface anywhere in it still refuses at once.
  if (pending || config.subnets.some((subnet) => !albSubnets.has(subnet))) {
    notSettled("The load balancer network interfaces are not all attached yet.");
  }
  return { attachedTaskEnis: attachedTaskEnis.sort(), reclaimingTaskEnis: reclaimingTaskEnis.sort(), taskIps };
}

const TARGET_STATES = new Set(["initial", "healthy", "unhealthy", "unhealthy.draining", "unused", "draining", "unavailable"]);
const TARGET_REASONS = new Set([
  "Elb.RegistrationInProgress", "Elb.InitialHealthChecking", "Target.ResponseCodeMismatch", "Target.Timeout",
  "Target.FailedHealthChecks", "Target.NotRegistered", "Target.NotInUse", "Target.DeregistrationInProgress",
  "Target.InvalidState", "Target.IpUnusable", "Target.HealthCheckDisabled", "Elb.InternalError",
]);

export async function verifyAwsInfrastructure(
  input: AwsStackInput, stack: AwsStack, template: AwsCfnTemplate, members: Readonly<Record<string, AwsNativeIdentity>>,
  read: AwsRead, allowedTaskEnis: readonly string[], checking?: AwsEvidenceCheck, recordedId: (logicalId: string) => string | undefined = () => undefined,
): Promise<{
  resources: readonly AwsNativeIdentity[]; albDnsName: string; targets: readonly AwsData[]; attachedTaskEnis: readonly string[];
  reclaimingTaskEnis: readonly string[];
}> {
  const ctx = infrastructure(input, stack, template, members, read);
  const [groups, mounts, alb] = await Promise.all([
    withAwsEvidence(verifyGroups(ctx), checking, "DescribeSecurityGroups/DescribeSecurityGroupRules/DescribeSecurityGroupReferences",
      recordedId("AlbSecurityGroup") ?? stack.id, recordedId("TaskSecurityGroup"), recordedId("EfsSecurityGroup")),
    withAwsEvidence(verifyStorage(ctx), checking, "DescribeFileSystems/DescribeFileSystemPolicy/DescribeAccessPoints/DescribeMountTargets",
      recordedId("FileSystem") ?? stack.id, recordedId("AccessPoint"), recordedId("MountA"), recordedId("MountB")),
    withAwsEvidence(verifyLoadBalancer(ctx), checking, "ELB load balancer, listener, rule and target group reads",
      recordedId("Alb") ?? stack.id, recordedId("Listener"), recordedId("Route"), recordedId("TargetGroup")),
    withAwsEvidence(verifyLog(ctx), checking, "DescribeLogGroups/ListTagsForResource", recordedId("LogGroup") ?? stack.id),
  ]);
  const [{ attachedTaskEnis, reclaimingTaskEnis, taskIps }, targetReply] = await Promise.all([
    withAwsEvidence(verifyEnis(ctx, groups, mounts, alb.albPath, allowedTaskEnis), checking, "DescribeNetworkInterfaces",
      recordedId("TaskSecurityGroup") ?? stack.id, ...allowedTaskEnis),
    withAwsEvidence(ctx.single("DescribeTargetHealth", { TargetGroupArn: alb.targetId }), checking, "DescribeTargetHealth", alb.targetId),
  ]);
  checking?.("DescribeTargetHealth", alb.targetId);
  if (targetReply.TargetGroupArn !== undefined && targetReply.TargetGroupArn !== alb.targetId) inconsistent("target health parent ARN");
  const seen = new Set<string>();
  const targets = rows(targetReply.TargetHealthDescriptions).map((row) => {
    const { Id, Port, AvailabilityZone } = record(row?.Target, "registered target");
    const { State, Reason } = record(row.TargetHealth, "registered target health");
    const ip = text(Id, "registered target IPv4 address");
    if (!isIPv4(ip) || seen.has(ip) || typeof State !== "string" || !TARGET_STATES.has(State) ||
        (Reason !== undefined && (typeof Reason !== "string" || !TARGET_REASONS.has(Reason)))) inconsistent("registered target health");
    seen.add(ip);
    if (!taskIps.has(ip) || Port !== alb.targetPort ||
        (AvailabilityZone !== undefined && AvailabilityZone !== "all" && !alb.zoneNames.some((zone) => zone === AvailabilityZone))) {
      drift("target group registered targets");
    }
    return {
      Target: { Id: ip, Port, ...(AvailabilityZone === undefined ? {} : { AvailabilityZone }) },
      TargetHealth: { State, ...(Reason === undefined ? {} : { Reason }) },
    };
  });
  return { resources: ctx.resources.sort((a, b) => a.logicalId.localeCompare(b.logicalId)), albDnsName: alb.dns, targets, attachedTaskEnis, reclaimingTaskEnis };
}

import { AwsRequestFailure, object, ownership, pages, rows, unconfirmedRead, type AwsData, type AwsEvidenceCheck, type AwsRead } from "./eve-aws-api.js";
import { awsPartition, type AwsConfig } from "./eve-aws-config.js";
import { AWS_DIGEST, awsResourceNames, type AwsTargetIdentity } from "./eve-aws-contract.js";
import { listAwsFamilyDefinitions } from "./eve-aws-ecs.js";
import type { AwsNativeIdentity, AwsTombstone } from "./eve-aws-state.js";

type Selector = Pick<AwsTargetIdentity, "environment" | "name" | "instance">;
type SecretAbsent = (name: string, arn?: string) => Promise<void>;

const FILE_SYSTEM = /^fs-[a-f0-9]{8,40}$/u;
const ACCESS_POINT = /^fsap-[a-f0-9]{8,40}$/u;
const MOUNT_TARGET = /^fsmt-[a-f0-9]{8,40}$/u;
const GROUP = /^sg-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const GROUP_RULE = /^sgr-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const ELB_ID = /^[a-f0-9]{16}$/u;
const ISO_DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;

function target(config: AwsConfig, selector: Selector) {
  const names = awsResourceNames(selector);
  const partition = awsPartition(config.region);
  const arn = (service: string, resource: string) => `arn:${partition}:${service}:${config.region}:${config.account}:${resource}`;
  return {
    config, names, arn,
    cluster: arn("ecs", `cluster/${names.cluster}`),
    service: arn("ecs", `service/${names.cluster}/${names.service}`),
    elb: arn("elasticloadbalancing", ""),
    definitions: [
      ["ServiceDefinition", names.serviceFamily],
      ["ConnectivityDefinition", names.connectivityFamily],
      ["MigrationDefinition", names.migrationFamily],
    ] as const,
  };
}

type Target = ReturnType<typeof target>;

function readable(read: AwsRead): AwsRead {
  return async (action, input) => {
    let result: AwsData | undefined;
    try {
      result = object(await read(action, input));
    } catch (error: unknown) {
      unconfirmedRead(`AWS ${action} did not provide readable native evidence.`, error, action);
    }
    return result ?? ownership(`AWS ${action} did not provide readable native evidence.`);
  };
}

async function namedAbsence(
  read: AwsRead, action: string, input: AwsData, codes: readonly string[], message: string,
): Promise<void> {
  try {
    await read(action, input);
  } catch (error: unknown) {
    if (error instanceof AwsRequestFailure) {
      if (codes.some((code) => error.says(code, message))) return;
      unconfirmedRead(`AWS ${action} did not prove exact name absence.`, error, action);
    }
  }
  ownership(`AWS ${action} did not prove exact name absence.`);
}

function repositoryAbsent(read: AwsRead, { config: { account }, names }: Target): Promise<void> {
  return namedAbsence(read, "DescribeRepositories", { registryId: account, repositoryNames: [names.repository] },
    ["RepositoryNotFoundException"], `The repository with name '${names.repository}' does not exist in the registry with id '${account}'`);
}

function roleAbsent(read: AwsRead, role: string): Promise<void> {
  return namedAbsence(read, "GetRole", { RoleName: role }, ["NoSuchEntityException", "NoSuchEntity"],
    `The role with name ${role} cannot be found.`);
}

function exactEcsMissing(items: readonly AwsData[], failures: readonly AwsData[], id: string): boolean {
  return items.length === 0 && failures.length === 1 && failures[0]?.arn === id && failures[0]?.reason === "MISSING";
}

async function ecsAbsent(read: AwsRead, scope: Target, kind: "cluster" | "service"): Promise<"missing" | "inactive"> {
  const cluster = kind === "cluster";
  const id = scope[kind];
  const result = cluster
    ? await read("DescribeClusters", { clusters: [id] })
    : await read("DescribeServices", { cluster: scope.cluster, services: [id] });
  const items = rows(result[cluster ? "clusters" : "services"], true);
  const failures = rows(result.failures, true);
  if (result.nextToken === undefined && result.NextToken === undefined) {
    if (exactEcsMissing(items, failures, id)) return "missing";
    const item = items[0];
    if (items.length === 1 && failures.length === 0 && item?.status === "INACTIVE" && item.clusterArn === scope.cluster &&
        (cluster ? item.clusterName === scope.names.cluster : item.serviceArn === id && item.serviceName === scope.names.service)) {
      return "inactive";
    }
  }
  return ownership(`AWS ECS did not prove that the exact ${kind} is absent or inactive.`);
}

async function logGroups(read: AwsRead, scope: Target): Promise<readonly AwsData[]> {
  const groups = await pages(read, "DescribeLogGroups", { logGroupNamePrefix: scope.names.logGroup }, "logGroups", "nextToken");
  const seen = new Set<string>();
  for (const group of groups) {
    const name = group.logGroupName;
    if (typeof name !== "string" || !/^[A-Za-z0-9./_#-]{1,512}$/u.test(name) ||
        !name.startsWith(scope.names.logGroup) || seen.has(name)) {
      ownership("AWS returned an invalid or duplicate log group in the scoped list.");
    }
    const arn = scope.arn("logs", `log-group:${name}`);
    if ((group.arn === undefined && group.logGroupArn === undefined) ||
        (group.arn !== undefined && group.arn !== `${arn}:*`) ||
        (group.logGroupArn !== undefined && group.logGroupArn !== arn)) {
      ownership("AWS returned a log group outside the selected account or region.");
    }
    seen.add(name);
  }
  return groups;
}

async function elbAbsent(read: AwsRead, scope: Target, kind: "loadBalancer" | "targetGroup"): Promise<void> {
  const loadBalancer = kind === "loadBalancer";
  const items = await pages(read, loadBalancer ? "DescribeLoadBalancers" : "DescribeTargetGroups", {},
    loadBalancer ? "LoadBalancers" : "TargetGroups", "Marker", "NextMarker");
  const seen = new Set<string>();
  for (const item of items) {
    const arn = item[loadBalancer ? "LoadBalancerArn" : "TargetGroupArn"];
    const name = item[loadBalancer ? "LoadBalancerName" : "TargetGroupName"];
    if (typeof arn !== "string" || !arn.startsWith(scope.elb) || typeof name !== "string" || seen.has(arn)) {
      ownership("AWS returned an invalid or duplicate load-balancing identity.");
    }
    const path = arn.slice(scope.elb.length);
    const pattern = loadBalancer
      ? /^loadbalancer\/(?:app|net|gwy)\/([A-Za-z0-9-]{1,32})\/[a-f0-9]{16}$/u
      : /^targetgroup\/([A-Za-z0-9-]{1,32})\/[a-f0-9]{16}$/u;
    if (pattern.exec(path)?.[1] !== name) ownership("AWS returned a load-balancing ARN that did not match its name.");
    if (name === scope.names[kind]) ownership("The exact AWS load-balancing name is still occupied.");
    seen.add(arn);
  }
}

export async function proveAwsNamesFree(
  config: AwsConfig, selector: Selector, read: AwsRead, secretAbsent: SecretAbsent, { logGroupHeld = false }: { logGroupHeld?: boolean } = {},
): Promise<void> {
  const scope = target(config, selector);
  const { names } = scope;
  const describe = readable(read);
  await repositoryAbsent(read, scope);
  await ecsAbsent(describe, scope, "cluster");
  for (const [, family] of scope.definitions) {
    if ((await listAwsFamilyDefinitions(describe, config, family, "ACTIVE")).length !== 0) {
      ownership("An exact AWS task definition family has an active revision without a recorded stack.");
    }
  }
  await roleAbsent(read, names.executionRole);
  await roleAbsent(read, names.taskRole);
  // A rolled-back retry under the same instance keeps its retained log group: the name is expected to be held, and that
  // retention is listed by destroy; every other name is read as before.
  if (!logGroupHeld && (await logGroups(describe, scope)).some((group) => group.logGroupName === names.logGroup)) {
    ownership("The exact AWS log group name is still occupied.");
  }
  await secretAbsent(names.secret);
  const groups = await pages(describe, "DescribeSecurityGroups", { Filters: [
    { Name: "vpc-id", Values: [config.vpc] },
    { Name: "group-name", Values: [names.albSecurityGroup, names.taskSecurityGroup, names.efsSecurityGroup] },
  ] }, "SecurityGroups");
  if (groups.length !== 0) ownership("The exact AWS security group names are not proved free in the selected VPC.");
  await elbAbsent(describe, scope, "loadBalancer");
  await elbAbsent(describe, scope, "targetGroup");
}

function timestamp(value: unknown, milliseconds = false): string | undefined {
  const time = value instanceof Date ? value.getTime()
    : typeof value === "string" && ISO_DATE.test(value) ? Date.parse(value)
    : milliseconds && typeof value === "number" && Number.isSafeInteger(value) ? value : NaN;
  if (!Number.isFinite(time)) return undefined;
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return undefined;
  const iso = date.toISOString();
  return ISO_DATE.test(iso) && (typeof value !== "string" || iso === value) ? iso : undefined;
}

function birthMatches(entry: AwsNativeIdentity, time: unknown, milliseconds = false): boolean {
  const { birth } = entry;
  return birth === undefined || ("createdAt" in birth && timestamp(time, milliseconds) === birth.createdAt);
}

function suffixMatches(id: string, prefix: string, suffix: RegExp): boolean {
  return id.startsWith(prefix) && suffix.test(id.slice(prefix.length));
}

function definitionIdentity(scope: Target, id: unknown) {
  if (typeof id !== "string") return undefined;
  for (const [logicalId, family] of scope.definitions) {
    const prefix = scope.arn("ecs", `task-definition/${family}:`);
    const revision = id.slice(prefix.length);
    if (id.startsWith(prefix) && /^[1-9]\d*$/u.test(revision) && Number.isSafeInteger(Number(revision))) {
      return { logicalId, family, revision: Number(revision) };
    }
  }
  return undefined;
}

function requireIdentity(condition: boolean): asserts condition {
  if (!condition) ownership("The AWS tombstone has an unexpected native identity or parent.");
}

// The strict proof fails any retained member it cannot confirm exactly and returns nothing, as it always has. In survey
// mode — the repeat destroy of a settled tombstone — a retained file system or log group that is proved absent (an empty
// exact read, or the service's not-found answer) is dropped instead: the user is told to remove them, so the repeat read
// proves they are gone rather than failing on them. A member that still exists with its exact birth is returned as a
// survivor; a replaced or unreadable one still fails, because neither its absence nor its identity is proved.
// Deleted-member absence is strict in both modes.
export async function proveAwsNativeAbsence(
  config: AwsConfig, selector: Selector, read: AwsRead, tombstone: AwsTombstone, secretAbsent: SecretAbsent, checking?: AwsEvidenceCheck,
  survey = false,
): Promise<undefined | readonly AwsNativeIdentity[]> {
  const scope = target(config, selector);
  const { names } = scope;
  const describe = readable(read);
  requireIdentity(object(tombstone) !== undefined && Array.isArray(tombstone.deleted) && Array.isArray(tombstone.retained));
  const seen = new Set<string>();
  for (const entry of [...tombstone.deleted, ...tombstone.retained]) {
    requireIdentity(object(entry) !== undefined && typeof entry.kind === "string" && typeof entry.id === "string" &&
      typeof entry.logicalId === "string" && /^[A-Za-z][A-Za-z0-9]{0,254}$/u.test(entry.logicalId));
    const key = `${entry.kind}\0${entry.id}`;
    requireIdentity(!seen.has(key));
    seen.add(key);
    const birth = entry.birth;
    if (birth !== undefined) {
      requireIdentity(typeof birth === "object" && birth !== null &&
        ("createdAt" in birth ? typeof birth.createdAt === "string" && timestamp(birth.createdAt) !== undefined
          : entry.kind === "AWS::IAM::Role" && typeof birth.roleId === "string" && /^AROA[A-Z0-9]{12,32}$/u.test(birth.roleId)));
    }
  }
  const deleted = new Map(tombstone.deleted.map((entry) => [entry.logicalId, entry]));
  requireIdentity(deleted.size === tombstone.deleted.length && seen.size !== 0);
  const fileSystem = tombstone.retained.find((entry) => entry.kind === "AWS::EFS::FileSystem");
  const retainedLog = tombstone.retained.find((entry) => entry.kind === "AWS::Logs::LogGroup");
  const exactParent = (logicalId: string, kind: AwsNativeIdentity["kind"]) => {
    const parent = deleted.get(logicalId);
    requireIdentity(parent?.kind === kind);
    return parent.id;
  };
  let cluster: Promise<"missing" | "inactive"> | undefined;
  const clusterAbsent = () => {
    const id = exactParent("Cluster", "AWS::ECS::Cluster");
    requireIdentity(id === scope.cluster || id === names.cluster);
    if (cluster === undefined) checking?.("DescribeClusters (absence)", scope.cluster);
    return cluster ??= ecsAbsent(describe, scope, "cluster");
  };

  const survivors: AwsNativeIdentity[] = [];
  for (const entry of tombstone.retained) {
    const { id, logicalId, parentId } = entry;
    switch (entry.kind) {
      case "AWS::EFS::FileSystem": {
        checking?.("DescribeFileSystems (retained birth)", id);
        requireIdentity(entry === fileSystem && logicalId === "FileSystem" && FILE_SYSTEM.test(id));
        // The raw read keeps the service's exact not-found answer; anything else about the read is evidence-shaped as before.
        let fileSystems: readonly AwsData[];
        try {
          fileSystems = await pages(describe, "DescribeFileSystems", { FileSystemId: id }, "FileSystems", "Marker", "NextMarker");
        } catch (error: unknown) {
          if (!survey || !(error instanceof AwsRequestFailure) || !error.identifies("FileSystemNotFound", id)) throw error;
          fileSystems = [];
        }
        if (fileSystems.length === 0 && survey) break;
        const fs = fileSystems[0];
        if (fileSystems.length !== 1 || fs === undefined || fs.FileSystemId !== id || fs.OwnerId !== config.account ||
            fs.FileSystemArn !== scope.arn("elasticfilesystem", `file-system/${id}`) ||
            fs.LifeCycleState !== "available" || !birthMatches(entry, fs.CreationTime)) {
          ownership("AWS did not confirm the exact retained file system.");
        }
        survivors.push(entry);
        break;
      }
      case "AWS::Logs::LogGroup": {
        checking?.("DescribeLogGroups (retained birth)", id);
        requireIdentity(entry === retainedLog && logicalId === "LogGroup" && id === names.logGroup &&
          entry.birth !== undefined && "createdAt" in entry.birth);
        const log = (await logGroups(describe, scope)).find((group) => group.logGroupName === id);
        if (log === undefined && survey) break;
        if (log === undefined || !birthMatches(entry, log.creationTime, true)) {
          ownership("AWS did not confirm the birth of the exact retained log group.");
        }
        survivors.push(entry);
        break;
      }
      case "AWS::ECS::TaskDefinition": {
        checking?.("ListTaskDefinitions and DescribeTaskDefinition (inactive revision)", id);
        const identity = definitionIdentity(scope, id);
        requireIdentity(identity !== undefined && logicalId === identity.logicalId);
        const active = await listAwsFamilyDefinitions(describe, config, identity.family, "ACTIVE");
        if (active.length !== 0) ownership("The retained task family has an unexpected native active revision.");
        const inactive = await listAwsFamilyDefinitions(describe, config, identity.family, "INACTIVE");
        if (!inactive.includes(id)) break;
        const definition = object((await describe("DescribeTaskDefinition", { taskDefinition: id })).taskDefinition);
        if (definition === undefined || definition.taskDefinitionArn !== id || definition.status !== "INACTIVE" ||
            definition.family !== identity.family || definition.revision !== identity.revision ||
            !birthMatches(entry, definition.registeredAt)) {
          ownership("AWS did not confirm the exact inactive task definition revision.");
        }
        const containers = rows(definition.containerDefinitions);
        const image = containers[0]?.image;
        const parts = typeof image === "string" ? image.split("@") : [];
        if (containers.length !== 1 || parts.length !== 2 || !AWS_DIGEST.test(parts[1] ?? "") ||
            !parts[0]?.startsWith(`${config.account}.dkr.ecr.${config.region}.`) ||
            parts[0].split("/").length !== 2 || !parts[0].endsWith(`/${names.repository}`)) {
          ownership("AWS did not confirm the digest-pinned image of the exact inactive task definition.");
        }
        survivors.push(entry);
        break;
      }
      case "AWS::ECS::Task": {
        checking?.("DescribeTasks (retained stopped task)", id, parentId);
        requireIdentity(parentId === scope.cluster && suffixMatches(id, scope.arn("ecs", `task/${names.cluster}/`), /^[a-f0-9]{32}$/u));
        let result: AwsData | undefined;
        try {
          result = object(await read("DescribeTasks", { cluster: parentId, tasks: [id] }));
        } catch (error: unknown) {
          const refusal = error instanceof AwsRequestFailure ? error.response : undefined;
          if (refusal?.kind === "service-error" && refusal.code === "ClusterNotFoundException" &&
              refusal.httpStatus === 400 && refusal.fault === "client" && refusal.retryable !== true &&
              await clusterAbsent() === "missing") break;
          unconfirmedRead("AWS DescribeTasks did not provide readable native evidence.", error, "DescribeTasks");
        }
        if (result === undefined) ownership("AWS DescribeTasks did not provide readable native evidence.");
        requireIdentity(result.nextToken === undefined && result.NextToken === undefined);
        const tasks = rows(result.tasks, true);
        const failures = rows(result.failures, true);
        if (exactEcsMissing(tasks, failures, id)) {
          await clusterAbsent();
          break;
        }
        const task = tasks[0];
        if (failures.length !== 0 || tasks.length !== 1 || task === undefined || task.taskArn !== id || task.clusterArn !== parentId ||
            task.lastStatus !== "STOPPED" || task.desiredStatus !== "STOPPED" ||
            definitionIdentity(scope, task.taskDefinitionArn) === undefined || !birthMatches(entry, task.createdAt)) {
          ownership("AWS did not confirm the exact retained stopped task.");
        }
        survivors.push(entry);
        break;
      }
      default:
        ownership("The AWS tombstone contains an unsupported retained resource kind.");
    }
  }

  let mounts: Promise<readonly AwsData[]> | undefined;
  for (const entry of tombstone.deleted) {
    const { id, logicalId, parentId } = entry;
    switch (entry.kind) {
      case "AWS::ECR::Repository":
        checking?.("DescribeRepositories (absence)", id);
        requireIdentity(logicalId === "Repository" && (id === names.repository || id === scope.arn("ecr", `repository/${names.repository}`)));
        await repositoryAbsent(read, scope);
        break;
      case "AWS::ECS::Cluster":
        requireIdentity(logicalId === "Cluster");
        await clusterAbsent();
        break;
      case "AWS::ECS::Service":
        requireIdentity(logicalId === "Service" && id === scope.service &&
          (parentId === undefined || parentId === scope.cluster || parentId === names.cluster));
        if (await clusterAbsent() === "inactive") {
          checking?.("DescribeServices (absence)", id);
          await ecsAbsent(describe, scope, "service");
        }
        break;
      case "AWS::IAM::Role":
        checking?.("GetRole (absence)", id);
        requireIdentity((logicalId === "ExecutionRole" && id === names.executionRole) ||
          (logicalId === "TaskRole" && id === names.taskRole));
        await roleAbsent(read, id);
        break;
      case "AWS::IAM::RolePolicy":
        requireIdentity(logicalId === "TaskMountPolicy" && id === `eden-sessions|${names.taskRole}` &&
          parentId === names.taskRole && exactParent("TaskRole", "AWS::IAM::Role") === names.taskRole);
        break;
      case "AWS::SecretsManager::Secret":
        checking?.("ListSecrets/DescribeSecret (absence)", id);
        requireIdentity(logicalId === "RuntimeSecret" &&
          suffixMatches(id, scope.arn("secretsmanager", `secret:${names.secret}-`), /^[A-Za-z0-9]{6}$/u));
        await secretAbsent(names.secret, id);
        break;
      case "AWS::EC2::SecurityGroup": {
        checking?.("DescribeSecurityGroups (absence)", id);
        requireIdentity(["TaskSecurityGroup", "AlbSecurityGroup", "EfsSecurityGroup"].includes(logicalId) &&
          GROUP.test(id) && (parentId === undefined || parentId === config.vpc));
        const groups = await pages(describe, "DescribeSecurityGroups", { Filters: [{ Name: "group-id", Values: [id] }] }, "SecurityGroups");
        if (groups.length !== 0) ownership("The exact AWS security group is not proved absent.");
        break;
      }
      case "AWS::EC2::SecurityGroupIngress": {
        checking?.("DescribeSecurityGroupRules (absence)", id, parentId);
        requireIdentity(logicalId === "TaskIngress" && GROUP_RULE.test(id) && parentId === exactParent("TaskSecurityGroup", "AWS::EC2::SecurityGroup"));
        const rules = await pages(describe, "DescribeSecurityGroupRules", {
          Filters: [{ Name: "security-group-rule-id", Values: [id] }],
        }, "SecurityGroupRules");
        if (rules.length !== 0) ownership("The exact AWS security group rule is not proved absent.");
        break;
      }
      case "AWS::EFS::AccessPoint":
      case "AWS::EFS::MountTarget": {
        const accessPoint = entry.kind === "AWS::EFS::AccessPoint";
        checking?.(accessPoint ? "DescribeAccessPoints (absence)" : "DescribeMountTargets (absence)", id, parentId);
        const pattern = accessPoint ? ACCESS_POINT : MOUNT_TARGET;
        requireIdentity((accessPoint ? logicalId === "AccessPoint" : logicalId === "MountA" || logicalId === "MountB") &&
          pattern.test(id) && parentId !== undefined && parentId === fileSystem?.id);
        const children = await (accessPoint
          ? pages(describe, "DescribeAccessPoints", { FileSystemId: parentId }, "AccessPoints")
          : (mounts ??= pages(describe, "DescribeMountTargets", { FileSystemId: parentId }, "MountTargets", "Marker", "NextMarker")));
        const childIds = new Set<string>();
        for (const child of children) {
          const childId = child[accessPoint ? "AccessPointId" : "MountTargetId"];
          if (typeof childId !== "string" || !pattern.test(childId) || childIds.has(childId) ||
              child.FileSystemId !== parentId || child.OwnerId !== config.account || childId === id) {
            ownership("The exact AWS file system child is not proved absent from its recorded parent.");
          }
          childIds.add(childId);
        }
        break;
      }
      case "AWS::ElasticLoadBalancingV2::LoadBalancer":
        checking?.("DescribeLoadBalancers (absence)", id);
        requireIdentity(logicalId === "Alb" && suffixMatches(id, `${scope.elb}loadbalancer/app/${names.loadBalancer}/`, ELB_ID));
        await elbAbsent(describe, scope, "loadBalancer");
        break;
      case "AWS::ElasticLoadBalancingV2::TargetGroup":
        checking?.("DescribeTargetGroups (absence)", id);
        requireIdentity(logicalId === "TargetGroup" && suffixMatches(id, `${scope.elb}targetgroup/${names.targetGroup}/`, ELB_ID));
        await elbAbsent(describe, scope, "targetGroup");
        break;
      case "AWS::ElasticLoadBalancingV2::Listener": {
        const alb = exactParent("Alb", "AWS::ElasticLoadBalancingV2::LoadBalancer");
        const path = alb.slice(`${scope.elb}loadbalancer/`.length);
        requireIdentity(logicalId === "Listener" && (parentId === undefined || parentId === alb) &&
          suffixMatches(id, `${scope.elb}listener/${path}/`, ELB_ID));
        break;
      }
      case "AWS::ElasticLoadBalancingV2::ListenerRule": {
        const listener = exactParent("Listener", "AWS::ElasticLoadBalancingV2::Listener");
        const path = listener.slice(`${scope.elb}listener/`.length);
        requireIdentity(logicalId === "Route" && (parentId === undefined || parentId === listener) &&
          suffixMatches(id, `${scope.elb}listener-rule/${path}/`, ELB_ID));
        break;
      }
      default:
        ownership("The AWS tombstone contains an unsupported deleted resource kind.");
    }
  }
  return survey ? survivors : undefined;
}

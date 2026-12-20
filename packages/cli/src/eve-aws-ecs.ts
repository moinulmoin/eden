import { isDeepStrictEqual } from "node:util";

import {
  AwsRequestFailure, awsBirth, awsConfiguration, object, ownership, pages, rows, stringPages, unconfirmedRead, type AwsData, type AwsRead,
} from "./eve-aws-api.js";
import type { AwsConfig } from "./eve-aws-config.js";
import { AWS_DIGEST, awsFailure, awsResourceNames, awsTags } from "./eve-aws-contract.js";
import { awsArn, sameTags, tagMap, type AwsStack } from "./eve-aws-stack.js";
import type { AwsNativeIdentity } from "./eve-aws-state.js";
import type { AwsCfnTemplate, AwsStackInput } from "./eve-aws-template.js";
import { EveCliError } from "./eve.js";

const definitionOutputs = {
  ServiceDefinition: "ServiceTaskDefinitionArn",
  ConnectivityDefinition: "ConnectivityTaskDefinitionArn",
  MigrationDefinition: "MigrationTaskDefinitionArn",
} as const;
const taskStatus = new Set(["PROVISIONING", "PENDING", "ACTIVATING", "RUNNING", "DEACTIVATING", "STOPPING", "DEPROVISIONING", "STOPPED", "DELETED"]);
const activeDeployment = new Set(["PENDING", "IN_PROGRESS", "STOP_REQUESTED", "ROLLBACK_REQUESTED", "ROLLBACK_IN_PROGRESS"]);
const terminalDeployment = new Set(["SUCCESSFUL", "STOPPED", "ROLLBACK_SUCCESSFUL", "ROLLBACK_FAILED"]);
const clusterPattern = /^(arn:[a-z-]+:ecs:[a-z0-9-]+:\d{12}:)cluster\/([A-Za-z0-9_-]{1,255})$/u;
const taskId = /^[a-f0-9]{32}$/u;
const revisionId = /^[1-9]\d{0,9}$/u;
const definitionId = /^[A-Za-z0-9_-]{1,255}:[1-9]\d{0,9}$/u;
const deploymentId = /^[A-Za-z0-9_-]{1,128}$/u;

function drift(message: string): never {
  throw awsFailure("EVE_AWS_DRIFT", message);
}

export async function listAwsFamilyDefinitions(
  read: AwsRead, config: AwsConfig, family: string, status: "ACTIVE" | "INACTIVE",
): Promise<readonly string[]> {
  const prefix = awsArn(config, "ecs", `task-definition/${family}:`);
  const arns = await stringPages(read, "ListTaskDefinitions", { familyPrefix: family, status }, "taskDefinitionArns", "nextToken");
  if (arns.some((arn) => !arn.startsWith(prefix) || !revisionId.test(arn.slice(prefix.length)))) {
    ownership("ECS returned an out-of-scope task definition in the exact family inventory.");
  }
  return arns;
}

function record(value: unknown): AwsData {
  return object(value) ?? ownership("AWS returned incomplete ECS configuration.");
}

function list(value: unknown, absentMeansEmpty = false): readonly AwsData[] {
  return rows(Array.isArray(value) ? Array.from(value) : value, absentMeansEmpty);
}

function scoped(value: unknown, prefix: string, suffix: RegExp): value is string {
  return typeof value === "string" && value.startsWith(prefix) && suffix.test(value.slice(prefix.length));
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    ownership("AWS returned an invalid ECS task or service count.");
  }
  return value;
}

function proofReader(read: AwsRead): AwsRead {
  return async (action, input) => {
    let result: AwsData;
    try {
      result = await read(action, input);
    } catch (error: unknown) {
      if (error instanceof EveCliError && error.code === "EVE_AWS_SCOPE_MISMATCH") {
        throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "AWS could not confirm the selected ECS account and region.");
      }
      if ((error instanceof EveCliError && error.code === "EVE_AWS_ACCESS_FAILED") ||
          (error instanceof AwsRequestFailure && ["AccessDeniedException", "AccessDenied", "ExpiredTokenException"].includes(error.code))) {
        throw awsFailure("EVE_AWS_ACCESS_FAILED", "AWS denied an ECS or Application Auto Scaling read.");
      }
      unconfirmedRead("AWS did not confirm the exact ECS or Application Auto Scaling read.", error, action);
    }
    const reply = record(result);
    if (action !== "DescribeTasks" && list(reply.failures, true).length !== 0) ownership("AWS reported a failed or partial ECS read.");
    return reply;
  };
}

async function listArns(
  read: AwsRead, action: string, input: AwsData, key: string, prefix: string, suffix: RegExp,
): Promise<readonly string[]> {
  const entries = await pages(async (name, request) => {
    const reply = await read(name, request);
    const arns = reply[key];
    if (!Array.isArray(arns) || reply.NextToken !== undefined) ownership("AWS did not return a complete ECS ARN page.");
    return { ...reply, [key]: Array.from(arns, (arn) => {
      if (!scoped(arn, prefix, suffix)) ownership("An AWS ECS list returned an ARN outside the exact requested scope.");
      return { arn };
    }) };
  }, action, input, key, "nextToken");
  const ids = entries.map((entry) => entry.arn as string);
  if (new Set(ids).size !== ids.length) ownership("AWS returned a duplicate ARN in an ECS list.");
  return ids;
}

function exactRows(reply: AwsData, key: string, idKey: string, ids: readonly string[]): readonly AwsData[] {
  if (reply.nextToken !== undefined || reply.NextToken !== undefined || reply.IsTruncated === true) {
    ownership("AWS returned an incomplete exact ECS description.");
  }
  const expected = new Set(ids);
  const byId = new Map<string, AwsData>();
  for (const row of list(reply[key])) {
    const id = row[idKey];
    if (typeof id !== "string" || !expected.has(id) || byId.has(id)) {
      ownership("AWS did not describe the exact requested ECS identities.");
    }
    byId.set(id, row);
  }
  return ids.map((id) => byId.get(id) ?? ownership("AWS omitted a requested ECS identity."));
}

function stripDefaults(value: AwsData, defaults: AwsData): AwsData {
  return Object.fromEntries(Object.entries(value).filter(([key, item]) =>
    !Object.hasOwn(defaults, key) || !isDeepStrictEqual(item, defaults[key])));
}

function without(value: AwsData, keys: readonly string[]): AwsData {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

function stringSet(value: unknown): readonly string[] {
  if (!Array.isArray(value)) ownership("AWS did not return an exact ECS set.");
  const result = Array.from(value, (item) => {
    if (typeof item !== "string" || item.length === 0) ownership("AWS did not return an exact ECS set.");
    return item;
  });
  if (new Set(result).size !== result.length) ownership("AWS returned a duplicate member in an ECS set.");
  return result.sort();
}

async function readTasks(
  read: AwsRead, clusterArn: string, arns: readonly string[], stoppedOnly?: ReadonlySet<string>,
): Promise<{ tasks: readonly AwsData[]; stale: boolean }> {
  const match = clusterPattern.exec(clusterArn);
  if (match === null) ownership("The ECS task read needs the exact cluster ARN.");
  const [, scope, cluster] = match;
  if (new Set(arns).size !== arns.length || Array.from(arns).some((arn) => !scoped(arn, `${scope}task/${cluster}/`, taskId))) {
    ownership("The ECS task read needs unique task ARNs in the exact cluster.");
  }

  const tasks: AwsData[] = [];
  let stale = false;
  for (let offset = 0; offset < arns.length; offset += 100) {
    const batch = arns.slice(offset, offset + 100);
    const reply = await read("DescribeTasks", { cluster: clusterArn, tasks: batch, include: ["TAGS"] });
    const missing = new Set<string>();
    for (const { arn, reason } of list(reply.failures, true)) {
      if (reason !== "MISSING" || typeof arn !== "string" || !stoppedOnly?.has(arn) || !batch.includes(arn) || missing.has(arn)) {
        ownership("AWS reported a failed or partial ECS read.");
      }
      missing.add(arn);
    }
    if (missing.size !== 0) stale = true;
    const described = missing.size !== 0 && reply.tasks === undefined ? { ...reply, tasks: [] } : reply;
    for (const task of exactRows(described, "tasks", "taskArn", batch.filter((arn) => !missing.has(arn)))) {
      if (task.clusterArn !== clusterArn || !scoped(task.taskDefinitionArn, `${scope}task-definition/`, definitionId) ||
          (task.desiredStatus !== "RUNNING" && task.desiredStatus !== "STOPPED") ||
          typeof task.lastStatus !== "string" || !taskStatus.has(task.lastStatus) ||
          (task.lastStatus === "STOPPED" && task.desiredStatus !== "STOPPED")) {
        ownership("AWS returned an ambiguous task identity or lifecycle state.");
      }
      const containers = list(task.containers, true);
      const overrides = task.overrides === undefined ? {} : record(task.overrides);
      const named = new Set<string>();
      for (const override of list(overrides.containerOverrides, true)) {
        if (typeof override.name !== "string" || named.has(override.name) ||
            !containers.some((container) => container.name === override.name) || Object.keys(override).length !== 1) {
          drift("An ECS task has unexpected container overrides.");
        }
        named.add(override.name);
      }
      if (Object.keys(stripDefaults(without(overrides, ["containerOverrides"]), { inferenceAcceleratorOverrides: [] })).length !== 0 ||
          (task.enableExecuteCommand !== undefined && task.enableExecuteCommand !== false) ||
          (task.capacityProviderName !== undefined && task.capacityProviderName !== "FARGATE") ||
          (task.launchType !== undefined && task.launchType !== "FARGATE")) {
        drift("An ECS task has unexpected overrides, execution access or capacity.");
      }
      list(task.attachments, true);
      tagMap(list(task.tags, true), true);
      tasks.push(task);
    }
  }
  return { tasks, stale };
}

// `agedOut` names tasks a durable receipt already proved STOPPED: ECS may have expired them, and only those may be missing.
export async function readAwsTasks(
  read: AwsRead, clusterArn: string, arns: readonly string[], agedOut?: ReadonlySet<string>,
): Promise<readonly AwsData[]> {
  return (await readTasks(proofReader(read), clusterArn, arns, agedOut)).tasks;
}

export async function readAwsJobTasks(
  read: AwsRead, clusterArn: string, arns: readonly string[], stoppedOnly: ReadonlySet<string>,
): Promise<readonly AwsData[] | undefined> {
  const { tasks, stale } = await readTasks(proofReader(read), clusterArn, arns, stoppedOnly);
  return stale ? undefined : tasks;
}

function resolve(value: unknown, references: AwsData, mappings: AwsData | undefined): unknown {
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.map((part) => resolve(part, references, mappings));
  const expression = record(value);
  if (Object.hasOwn(expression, "Ref") || Object.hasOwn(expression, "Fn::GetAtt")) {
    const attribute = expression["Fn::GetAtt"];
    const key = typeof expression.Ref === "string" ? expression.Ref :
      Array.isArray(attribute) && attribute.length === 2 && attribute.every((part) => typeof part === "string")
        ? attribute.join(".") : undefined;
    const resolved = key === undefined || !Object.hasOwn(references, key) ? undefined : references[key];
    if (Object.keys(expression).length !== 1 || ((typeof resolved !== "string" || resolved.length === 0) && typeof resolved !== "number")) {
      ownership("The ECS template has an unresolved stack reference.");
    }
    return resolved;
  }
  if (Object.hasOwn(expression, "Fn::Join")) {
    const join = expression["Fn::Join"];
    if (Object.keys(expression).length !== 1 || !Array.isArray(join) || join.length !== 2 || join[0] !== "" || !Array.isArray(join[1])) {
      ownership("The ECS template has an unsupported stack expression.");
    }
    const parts = join[1].map((part: unknown) => resolve(part, references, mappings));
    if (parts.some((part: unknown) => typeof part !== "string")) ownership("The ECS template has an unresolved string reference.");
    return parts.join("");
  }
  if (Object.hasOwn(expression, "Fn::FindInMap")) {
    const lookup = expression["Fn::FindInMap"];
    if (Object.keys(expression).length !== 1 || !Array.isArray(lookup) || lookup.length !== 3) {
      ownership("The ECS template has an unsupported stack expression.");
    }
    const [group, name, field] = lookup.map((part: unknown) => resolve(part, references, mappings));
    const found = typeof group === "string" && typeof name === "string" && typeof field === "string" && mappings !== undefined
      ? object(object(mappings[group])?.[name])?.[field] : undefined;
    if (typeof found !== "string" || found.length === 0) ownership("The ECS template has an unresolved stack mapping.");
    return found;
  }
  return Object.fromEntries(Object.entries(expression).map(([key, part]) => {
    if (key.startsWith("Fn::")) ownership("The ECS template has an unsupported stack expression.");
    const nativeKey = key === "EFSVolumeConfiguration" ? "efsVolumeConfiguration" : key === "FilesystemId"
      ? "fileSystemId" : key === "IAM" ? "iam" : key.charAt(0).toLowerCase() + key.slice(1);
    return [nativeKey, resolve(part, references, mappings)];
  }));
}

function proveTags(
  properties: AwsData, actual: unknown, input: AwsStackInput, stack: AwsStack, stackName: string,
  logicalId: string, role: string, release?: string,
): Readonly<Record<string, string>> {
  const expected = awsTags(input.identity, role, release, input.harnessTags);
  const template = tagMap(list(properties.Tags));
  const observed = tagMap(list(actual), true);
  const allowed = {
    ...expected,
    "aws:cloudformation:stack-id": stack.id,
    "aws:cloudformation:stack-name": stackName,
    "aws:cloudformation:logical-id": logicalId,
  };
  if (Object.keys(template).length !== Object.keys(expected).length || !sameTags(template, expected) ||
      !sameTags(observed, expected) || Object.entries(observed).some(([key, value]) => !Object.hasOwn(allowed, key) ||
      (allowed as Readonly<Record<string, string>>)[key] !== value)) {
    ownership("The exact ECS resource does not have its recorded tags.");
  }
  return expected;
}

function normalizedDefinition(properties: AwsData): AwsData {
  const definition = stripDefaults(properties, {
    placementConstraints: [], inferenceAccelerators: [], volumes: [], enableFaultInjection: false, ephemeralStorage: { sizeInGiB: 20 },
  });
  definition.containerDefinitions = list(definition.containerDefinitions).map((raw) => {
    const container = stripDefaults(raw, {
      cpu: 0, memory: 0, memoryReservation: 0, portMappings: [], mountPoints: [], environment: [], environmentFiles: [],
      credentialSpecs: [], dependsOn: [], dnsSearchDomains: [], dnsServers: [], dockerLabels: {}, dockerSecurityOptions: [],
      extraHosts: [], links: [], resourceRequirements: [], secrets: [], systemControls: [], ulimits: [], volumesFrom: [],
      disableNetworking: false, interactive: false, privileged: false, pseudoTerminal: false, readonlyRootFilesystem: false,
      versionConsistency: "enabled",
    });
    if (container.portMappings !== undefined) {
      container.portMappings = list(container.portMappings).map((mapping) =>
        stripDefaults({ protocol: "tcp", ...mapping }, { hostPort: mapping.containerPort }));
    }
    if (container.mountPoints !== undefined) {
      container.mountPoints = list(container.mountPoints).map((mount) => ({ readOnly: false, ...mount }));
    }
    if (container.secrets !== undefined) {
      const names = new Set<string>();
      const entries = list(container.secrets).map((secret) => {
        if (typeof secret.name !== "string" || typeof secret.valueFrom !== "string" || names.has(secret.name)) {
          ownership("AWS returned an incomplete or duplicate ECS secret reference.");
        }
        names.add(secret.name);
        return { ...secret, name: secret.name, valueFrom: secret.valueFrom };
      });
      container.secrets = entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    }
    if (container.restartPolicy !== undefined) {
      const policy = stripDefaults(record(container.restartPolicy), { ignoredExitCodes: [], restartAttemptPeriod: 300 });
      if (isDeepStrictEqual(policy, { enabled: false })) delete container.restartPolicy;
      else container.restartPolicy = policy;
    }
    if (container.linuxParameters !== undefined) {
      // ECS returns devices and tmpfs as empty lists whenever LinuxParameters is set.
      const linux = stripDefaults(record(container.linuxParameters), { initProcessEnabled: false, devices: [], tmpfs: [] });
      if (Object.keys(linux).length === 0) delete container.linuxParameters;
      else container.linuxParameters = linux;
    }
    if (container.logConfiguration !== undefined) {
      const log = stripDefaults(record(container.logConfiguration), { secretOptions: [] });
      if (log.options !== undefined) log.options = stripDefaults(record(log.options), { "awslogs-create-group": "false" });
      container.logConfiguration = log;
    }
    return container;
  });
  if (definition.volumes !== undefined) {
    definition.volumes = list(definition.volumes).map((raw) => {
      const volume = stripDefaults(raw, { configuredAtLaunch: false });
      if (volume.efsVolumeConfiguration !== undefined) {
        volume.efsVolumeConfiguration = stripDefaults(record(volume.efsVolumeConfiguration), { rootDirectory: "/" });
      }
      return volume;
    });
  }
  return definition;
}

function normalizedNetwork(value: unknown): AwsData {
  const network = record(value);
  const vpc = record(network.awsvpcConfiguration);
  return { ...network, awsvpcConfiguration: { ...vpc, subnets: stringSet(vpc.subnets), securityGroups: stringSet(vpc.securityGroups) } };
}

function normalizedService(properties: AwsData): AwsData {
  const service = stripDefaults(properties, {
    capacityProviderStrategy: [], enableECSManagedTags: false, enableExecuteCommand: false, healthCheckGracePeriodSeconds: 0,
    placementConstraints: [], placementStrategy: [], serviceRegistries: [], vpcLatticeConfigurations: [], volumeConfigurations: [],
    serviceConnectConfiguration: { enabled: false }, resourceManagementType: "CUSTOMER",
  });
  service.networkConfiguration = normalizedNetwork(service.networkConfiguration);
  const deployment = stripDefaults(record(service.deploymentConfiguration), { strategy: "ROLLING", bakeTimeInMinutes: 0, lifecycleHooks: [] });
  deployment.deploymentCircuitBreaker = stripDefaults(record(deployment.deploymentCircuitBreaker), {
    resetOnHealthyTask: true, thresholdConfiguration: { type: "BOUNDED_PERCENT", value: 50 },
  });
  if (deployment.alarms !== undefined) {
    const alarms = stripDefaults(record(deployment.alarms), { alarmNames: [], enable: false, rollback: false });
    if (Object.keys(alarms).length === 0) delete deployment.alarms;
    else deployment.alarms = alarms;
  }
  service.deploymentConfiguration = deployment;
  return service;
}

async function readServiceDeployments(read: AwsRead, clusterArn: string, serviceArn: string, service: AwsData) {
  const prefix = serviceArn.replace(":service/", ":service-deployment/") + "/";
  const revisionPrefix = serviceArn.replace(":service/", ":service-revision/") + "/";
  const parse = (value: AwsData) => {
    const { serviceDeploymentArn, status } = value;
    if (!scoped(serviceDeploymentArn, prefix, deploymentId) || value.clusterArn !== clusterArn || value.serviceArn !== serviceArn ||
        typeof status !== "string" || (!activeDeployment.has(status) && !terminalDeployment.has(status))) {
      ownership("AWS returned an ECS deployment outside the exact service or with unknown state.");
    }
    return { serviceDeploymentArn, status };
  };

  const listed = await pages(async (action, input) => {
    const reply = await read(action, input);
    if (reply.NextToken !== undefined) ownership("AWS returned an invalid ECS deployment continuation.");
    return { ...reply, serviceDeployments: list(reply.serviceDeployments) };
  }, "ListServiceDeployments", { cluster: clusterArn, service: serviceArn }, "serviceDeployments", "nextToken");
  const byArn = new Map<string, ReturnType<typeof parse> & { targetServiceRevisionArn?: string }>();
  for (const row of listed) {
    const summary = parse(row);
    if (byArn.has(summary.serviceDeploymentArn) ||
        (row.targetServiceRevisionArn !== undefined && !scoped(row.targetServiceRevisionArn, revisionPrefix, deploymentId))) {
      ownership("AWS returned a duplicate ECS deployment or an unrelated service revision.");
    }
    byArn.set(summary.serviceDeploymentArn, {
      ...summary, ...(row.targetServiceRevisionArn === undefined ? {} : { targetServiceRevisionArn: row.targetServiceRevisionArn }),
    });
  }
  const current = service.currentServiceDeployment;
  if (current !== undefined && (typeof current !== "string" || !byArn.has(current))) {
    ownership("AWS did not list the exact service's current deployment.");
  }

  const ids = [...byArn.keys()];
  const deployments: (ReturnType<typeof parse> & { targetServiceRevisionArn?: string })[] = [];
  let active = [...byArn.values()].some(({ status }) => activeDeployment.has(status));
  let pending = active;
  for (let offset = 0; offset < ids.length; offset += 20) {
    const batch = ids.slice(offset, offset + 20);
    const reply = await read("DescribeServiceDeployments", { serviceDeploymentArns: batch });
    for (const row of exactRows(reply, "serviceDeployments", "serviceDeploymentArn", batch)) {
      const deployment = parse(row);
      const target = row.targetServiceRevision === undefined ? undefined : record(row.targetServiceRevision);
      for (const revision of [
        ...list(row.sourceServiceRevisions, true),
        ...(target === undefined ? [] : [target]),
      ]) {
        if (!scoped(revision.arn, revisionPrefix, deploymentId)) ownership("AWS returned a deployment revision outside the exact service.");
      }
      const listedTarget = byArn.get(deployment.serviceDeploymentArn)?.targetServiceRevisionArn;
      if (listedTarget !== undefined && target?.arn !== listedTarget) {
        ownership("AWS did not confirm the listed ECS deployment's exact target revision.");
      }
      active ||= activeDeployment.has(deployment.status);
      pending ||= active || (deployment.serviceDeploymentArn === current && deployment.status !== "SUCCESSFUL");
      deployments.push({ ...deployment, ...(target === undefined ? {} : { targetServiceRevisionArn: target.arn as string }) });
    }
  }
  const revisions = new Set<string>();
  const currentRevisions = list(service.currentServiceRevisions, true).map((value) => {
    const { arn } = value;
    if (!scoped(arn, revisionPrefix, deploymentId) || revisions.has(arn)) {
      ownership("AWS returned a duplicate or unrelated current ECS service revision.");
    }
    revisions.add(arn);
    return { arn, requestedTaskCount: count(value.requestedTaskCount), pendingTaskCount: count(value.pendingTaskCount), runningTaskCount: count(value.runningTaskCount) };
  });
  return { deployments, currentRevisions, current, pending, active };
}

export async function verifyAwsEcs(
  input: AwsStackInput, stack: AwsStack, template: AwsCfnTemplate, members: Readonly<Record<string, AwsNativeIdentity>>, reader: AwsRead,
): Promise<{
  resources: readonly AwsNativeIdentity[];
  clusterArn: string;
  serviceArn?: string;
  definitions: Readonly<Record<string, string>>;
  service?: AwsData;
  tasks: readonly AwsData[];
}> {
  const read = proofReader(reader);
  const names = awsResourceNames(input.identity);
  const clusterArn = awsArn(input.config, "ecs", `cluster/${names.cluster}`);
  const serviceArn = awsArn(input.config, "ecs", `service/${names.cluster}/${names.service}`);
  const resources: AwsNativeIdentity[] = [];
  const resource = (logicalId: string, kind: AwsNativeIdentity["kind"]) => {
    const target = template.Resources[logicalId];
    const member = members[logicalId];
    if (target?.Type !== kind || member?.kind !== kind || member.logicalId !== logicalId) {
      ownership("The exact ECS resource is not a member of the recorded stack template.");
    }
    return { member, properties: record(target.Properties) };
  };
  const remember = (member: AwsNativeIdentity, parentId: string, configuration: unknown, birth?: AwsNativeIdentity["birth"]) => {
    const digest = awsConfiguration(configuration);
    if ((member.parentId !== undefined && member.parentId !== parentId) ||
        (member.birth !== undefined && !isDeepStrictEqual(member.birth, birth))) {
      ownership("The exact ECS resource has a different parent or creation time.");
    }
    if (member.configuration !== undefined && member.configuration !== digest) drift("The ECS configuration disagrees with its receipt.");
    resources.push({ ...member, parentId, configuration: digest, ...(birth === undefined ? {} : { birth }) });
  };

  const clusterResource = resource("Cluster", "AWS::ECS::Cluster");
  if ((clusterResource.member.id !== clusterArn && clusterResource.member.id !== names.cluster) ||
      clusterResource.properties.ClusterName !== names.cluster || stack.outputs.ClusterArn !== clusterArn) {
    ownership("The recorded ECS cluster does not match the exact stack member and scope.");
  }
  const cluster = exactRows(
    await read("DescribeClusters", { clusters: [clusterArn], include: ["TAGS"] }), "clusters", "clusterArn", [clusterArn],
  )[0]!;
  if (cluster.status !== "ACTIVE" || cluster.clusterName !== names.cluster) ownership("AWS did not confirm the exact active ECS cluster.");
  const clusterTags = proveTags(clusterResource.properties, cluster.tags, input, stack, names.stack, "Cluster", "cluster");
  remember(clusterResource.member, stack.id, { clusterArn, tags: clusterTags });

  const candidate = Object.hasOwn(template.Resources, "Service");
  const listed = await listArns(read, "ListServices", { cluster: clusterArn }, "serviceArns",
    awsArn(input.config, "ecs", `service/${names.cluster}/`), deploymentId);
  if (listed.length !== (candidate ? 1 : 0) || (candidate && listed[0] !== serviceArn) ||
      (cluster.activeServicesCount !== undefined && count(cluster.activeServicesCount) !== listed.length)) {
    ownership("AWS did not list exactly the ECS services expected in the dedicated cluster.");
  }

  const definitions: Record<string, string> = {};
  const mappings = object(template.Mappings);
  const references: AwsData = {
    Cluster: clusterArn, DesiredCount: stack.desired,
    "Repository.RepositoryUri": stack.outputs.RepositoryUri,
    "ExecutionRole.Arn": stack.outputs.ExecutionRoleArn,
    "TaskRole.Arn": stack.outputs.TaskRoleArn,
    FileSystem: stack.outputs.FileSystemId, AccessPoint: stack.outputs.AccessPointId,
    LogGroup: stack.outputs.LogGroupName, RuntimeSecret: stack.outputs.RuntimeSecretArn,
    TargetGroup: stack.outputs.TargetGroupArn, TaskSecurityGroup: stack.outputs.TaskSecurityGroupId,
  };
  const families = {
    ServiceDefinition: names.serviceFamily, ConnectivityDefinition: names.connectivityFamily, MigrationDefinition: names.migrationFamily,
  };
  const release = candidate
    ? tagMap(list(record(template.Resources.ServiceDefinition?.Properties).Tags))["dev.eden.release"] ??
      ownership("The ECS candidate template does not identify its exact release.")
    : undefined;
  const roles = { ServiceDefinition: "service", ConnectivityDefinition: "connectivity", MigrationDefinition: "migration" };
  for (const logicalId of Object.keys(definitionOutputs) as (keyof typeof definitionOutputs)[]) {
    const output = stack.outputs[definitionOutputs[logicalId]];
    if (!candidate) {
      if (output !== undefined || members[logicalId] !== undefined || template.Resources[logicalId] !== undefined) {
        ownership("The foundation has an unexpected ECS task definition.");
      }
      continue;
    }
    const taskDefinition = resource(logicalId, "AWS::ECS::TaskDefinition");
    const family = families[logicalId];
    const prefix = awsArn(input.config, "ecs", `task-definition/${family}:`);
    if (!scoped(output, prefix, revisionId) || taskDefinition.member.id !== output || taskDefinition.properties.Family !== family) {
      ownership("The recorded ECS task definition is not the exact scoped stack revision.");
    }
    const reply = await read("DescribeTaskDefinition", { taskDefinition: output, include: ["TAGS"] });
    if (reply.nextToken !== undefined || reply.NextToken !== undefined || reply.IsTruncated === true) {
      ownership("AWS returned an incomplete ECS task definition description.");
    }
    const observed = record(reply.taskDefinition);
    if (observed.taskDefinitionArn !== output || observed.family !== family ||
        observed.revision !== Number(output.slice(prefix.length)) || observed.status !== "ACTIVE") {
      ownership("AWS did not confirm the exact active ECS task definition revision.");
    }
    const expected = normalizedDefinition(record(resolve(without(taskDefinition.properties, ["Tags"]), references, mappings)));
    const image = list(expected.containerDefinitions)[0]?.image;
    const repository = references["Repository.RepositoryUri"];
    if (typeof image !== "string" || typeof repository !== "string" || !image.startsWith(`${repository}@`) ||
        !AWS_DIGEST.test(image.slice(repository.length + 1))) {
      ownership("The ECS template does not resolve to its exact digest-pinned image URI.");
    }
    const actual = normalizedDefinition(without(observed, [
      "taskDefinitionArn", "revision", "status", "registeredAt", "registeredBy", "compatibilities", "requiresAttributes",
    ]));
    if (!isDeepStrictEqual(actual, expected)) drift("An ECS task definition does not match the committed workload configuration.");
    const tags = proveTags(taskDefinition.properties, reply.tags, input, stack, names.stack, logicalId, roles[logicalId], release);
    remember(taskDefinition.member, stack.id, { ...actual, tags }, awsBirth(observed.registeredAt));
    references[logicalId] = output;
    definitions[logicalId] = output;
  }

  let service: AwsData | undefined;
  if (candidate) {
    const target = resource("Service", "AWS::ECS::Service");
    if (target.member.id !== serviceArn || stack.outputs.ServiceArn !== serviceArn) ownership("The exact ECS service is not the recorded stack member.");
    const observed = exactRows(await read("DescribeServices", {
      cluster: clusterArn, services: [serviceArn], include: ["TAGS"],
    }), "services", "serviceArn", [serviceArn])[0]!;
    if (observed.clusterArn !== clusterArn || observed.serviceName !== names.service || observed.status !== "ACTIVE") {
      ownership("AWS did not confirm the exact active ECS service.");
    }
    if ((observed.platformFamily !== undefined && observed.platformFamily !== "Linux" && observed.platformFamily !== "LINUX") ||
        (observed.roleArn !== undefined && observed.roleArn !== awsArn(input.config, "iam", "role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS")) ||
        list(observed.taskSets, true).length !== 0) {
      drift("The ECS service has an unexpected platform, role or task set.");
    }
    const expected = normalizedService(record(resolve(without(target.properties, ["Tags"]), references, mappings)));
    const actual = normalizedService({
      ...without(observed, [
        "serviceArn", "clusterArn", "status", "createdAt", "createdBy", "currentServiceDeployment", "currentServiceRevisions",
        "deployments", "events", "pendingCount", "platformFamily", "roleArn", "runningCount", "tags", "taskSets",
      ]),
      cluster: observed.clusterArn,
    });
    if (!isDeepStrictEqual(actual, expected)) drift("The ECS service does not match the committed workload configuration.");
    const tags = proveTags(target.properties, observed.tags, input, stack, names.stack, "Service", "service");
    remember(target.member, clusterArn, {
      ...without(actual, ["desiredCount", "taskDefinition"]), tags,
    }, awsBirth(observed.createdAt));

    const scalable = await pages(async (action, request) => {
      const reply = await read(action, request);
      if (reply.nextToken !== undefined) ownership("AWS returned an invalid Auto Scaling continuation.");
      return { ...reply, ScalableTargets: list(reply.ScalableTargets) };
    }, "DescribeScalableTargets", {
      ServiceNamespace: "ecs", ScalableDimension: "ecs:service:DesiredCount", ResourceIds: [`service/${names.cluster}/${names.service}`],
    }, "ScalableTargets");
    if (scalable.some((target) => target.ResourceId !== `service/${names.cluster}/${names.service}` ||
        target.ScalableDimension !== "ecs:service:DesiredCount" || target.ServiceNamespace !== "ecs")) {
      ownership("Application Auto Scaling returned a target outside the exact ECS service.");
    }
    if (scalable.length !== 0) drift("The ECS service has an unexpected Application Auto Scaling target.");

    const seen = new Set<string>();
    const deployments = list(observed.deployments).map((deployment) => {
      const { id, status, taskDefinition, rolloutState } = deployment;
      if (typeof id !== "string" || !/^[A-Za-z0-9/_-]{1,128}$/u.test(id) || seen.has(id) ||
          (status !== "PRIMARY" && status !== "ACTIVE" && status !== "INACTIVE") ||
          !scoped(taskDefinition, awsArn(input.config, "ecs", `task-definition/${names.serviceFamily}:`), revisionId) ||
          (rolloutState !== "COMPLETED" && rolloutState !== "IN_PROGRESS" && rolloutState !== "FAILED")) {
        ownership("AWS returned an invalid ECS service deployment identity or state.");
      }
      seen.add(id);
      if ((deployment.launchType !== undefined && deployment.launchType !== actual.launchType) ||
          (deployment.platformVersion !== undefined && deployment.platformVersion !== actual.platformVersion) ||
          (deployment.networkConfiguration !== undefined && !isDeepStrictEqual(normalizedNetwork(deployment.networkConfiguration), actual.networkConfiguration)) ||
          list(deployment.capacityProviderStrategy, true).length !== 0 ||
          list(deployment.serviceConnectResources, true).length !== 0 ||
          deployment.fargateEphemeralStorage !== undefined ||
          (deployment.serviceConnectConfiguration !== undefined && !isDeepStrictEqual(deployment.serviceConnectConfiguration, { enabled: false }))) {
        drift("An ECS service deployment has unexpected network, platform or capacity configuration.");
      }
      return {
        id, status, taskDefinition, rolloutState, desiredCount: count(deployment.desiredCount),
        runningCount: count(deployment.runningCount), pendingCount: count(deployment.pendingCount),
      };
    });
    const primary = deployments.filter((deployment) => deployment.status === "PRIMARY");
    if (primary.length !== 1) ownership("AWS did not identify a single primary ECS service deployment.");
    const current = primary[0]!;
    const history = await readServiceDeployments(read, clusterArn, serviceArn, observed);
    const runningCount = count(observed.runningCount);
    const pendingCount = count(observed.pendingCount);
    const revision = history.currentRevisions[0];
    const revisionsStable = revision === undefined || (history.currentRevisions.length === 1 && revision.pendingTaskCount === 0 &&
      revision.requestedTaskCount === stack.desired && revision.runningTaskCount === stack.desired);
    const stable = !history.pending && revisionsStable && deployments.length === 1 && current.taskDefinition === definitions.ServiceDefinition &&
      current.rolloutState === "COMPLETED" && current.desiredCount === stack.desired && current.runningCount === stack.desired &&
      current.pendingCount === 0 && runningCount === stack.desired && pendingCount === 0;
    const drained = !history.active && stack.desired === 0 && runningCount === 0 && pendingCount === 0 &&
      history.currentRevisions.every((value) => value.requestedTaskCount === 0 && value.pendingTaskCount === 0 && value.runningTaskCount === 0) &&
      deployments.every((deployment) => deployment.rolloutState !== "IN_PROGRESS" && deployment.desiredCount === 0 &&
        deployment.runningCount === 0 && deployment.pendingCount === 0);
    service = {
      serviceArn, clusterArn, serviceName: names.service, status: observed.status, taskDefinition: observed.taskDefinition,
      desiredCount: stack.desired, runningCount, pendingCount, deployments, serviceDeployments: history.deployments, stable, drained,
      currentServiceRevisions: history.currentRevisions, ...(history.current === undefined ? {} : { currentServiceDeployment: history.current }),
    };
  } else if (stack.desired !== 0 || stack.outputs.ServiceArn !== undefined || members.Service !== undefined) {
    ownership("The foundation has an unexpected ECS service or desired count.");
  }

  for (const [logicalId, family] of [
    ["ServiceDefinition", names.serviceFamily], ["ConnectivityDefinition", names.connectivityFamily], ["MigrationDefinition", names.migrationFamily],
  ] as const) {
    const expected = definitions[logicalId];
    const active = await listAwsFamilyDefinitions(read, input.config, family, "ACTIVE");
    if (active.length !== (expected === undefined ? 0 : 1) || (expected !== undefined && active[0] !== expected)) {
      ownership("The AWS task family contains an unknown or missing active revision.");
    }
  }

  const taskPrefix = awsArn(input.config, "ecs", `task/${names.cluster}/`);
  const running = await listArns(read, "ListTasks", { cluster: clusterArn, desiredStatus: "RUNNING" }, "taskArns", taskPrefix, taskId);
  const stopped = await listArns(read, "ListTasks", { cluster: clusterArn, desiredStatus: "STOPPED" }, "taskArns", taskPrefix, taskId);
  const { tasks } = await readTasks(read, clusterArn, [...new Set([...running, ...stopped])]);
  return { resources, clusterArn, definitions, tasks, ...(service === undefined ? {} : { serviceArn, service }) };
}

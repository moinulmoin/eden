import { expect, test, vi } from "vitest";
import type { DeploymentCircuitBreaker, Service } from "@aws-sdk/client-ecs";

import { AwsRequestFailure, type AwsData, type AwsRead } from "../src/eve-aws-api.js";
import { parseAwsConfig } from "../src/eve-aws-config.js";
import { awsResourceNames, awsTags } from "../src/eve-aws-contract.js";
import { readAwsTasks, verifyAwsEcs } from "../src/eve-aws-ecs.js";
import type { AwsStack } from "../src/eve-aws-stack.js";
import type { AwsNativeIdentity } from "../src/eve-aws-state.js";
import { renderAwsStackPhase, type AwsCfnTemplate, type AwsStackInput } from "../src/eve-aws-template.js";

const input: AwsStackInput = {
  config: parseAwsConfig(JSON.stringify({
    account: "123456789012", region: "us-east-1", vpc: "vpc-11223344",
    subnets: ["subnet-11223344", "subnet-55667788"], hostname: "eve.example.test",
    certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    dbSecurityGroup: "sg-11223344",
  })),
  identity: {
    projectId: "a".repeat(64), instance: "11111111-1111-4111-8111-111111111111",
    environment: "preview", name: "example",
  },
};
const names = awsResourceNames(input.identity);
const nonce = "22222222-2222-4222-8222-222222222222";
const scope = "arn:aws:ecs:us-east-1:123456789012:";
const clusterArn = `${scope}cluster/${names.cluster}`;
const serviceArn = `${scope}service/${names.cluster}/${names.service}`;
const taskArn = `${scope}task/${names.cluster}/${"a".repeat(32)}`;
const serviceDefinitionArn = `${scope}task-definition/${names.serviceFamily}:2`;
const creationTime = new Date("2026-12-03T11:00:00.000Z");
const ownershipError = { code: "EVE_AWS_OWNERSHIP_UNPROVEN", remediation: expect.stringContaining("reconcile") };
const driftError = { code: "EVE_AWS_DRIFT", remediation: expect.stringContaining("configuration") };
const entrySource = "process.exit(0)";
const connectivitySource = "process.exit(1)";

const tags = (role: string, release?: string) =>
  Object.entries(awsTags(input.identity, role, release)).map(([key, value]) => ({ key, value }));
const member = (logicalId: string, kind: AwsNativeIdentity["kind"], id: string): AwsNativeIdentity => ({ logicalId, kind, id });

function foundation() {
  const phase = renderAwsStackPhase(input, { phase: "foundation", nonce });
  if (phase.phase !== "foundation") throw new Error("Expected the foundation");
  const stack: AwsStack = {
    id: `arn:aws:cloudformation:us-east-1:123456789012:stack/${names.stack}/${nonce}`,
    status: "CREATE_COMPLETE", nonce, desired: 0, outputs: { ClusterArn: clusterArn },
    tags: awsTags(input.identity, "stack"),
  };
  const members = { Cluster: member("Cluster", "AWS::ECS::Cluster", names.cluster) };
  const read: AwsRead = async (action, request) => {
    switch (action) {
      case "DescribeClusters":
        expect(request).toEqual({ clusters: [clusterArn], include: ["TAGS"] });
        return { clusters: [{ clusterArn, clusterName: names.cluster, status: "ACTIVE", tags: tags("cluster") }], failures: [] };
      case "ListServices":
        expect(request).toEqual({ cluster: clusterArn });
        return { serviceArns: [] };
      case "ListTaskDefinitions":
        expect([names.serviceFamily, names.connectivityFamily, names.migrationFamily]).toContain(request.familyPrefix);
        expect(request.status).toBe("ACTIVE");
        return { taskDefinitionArns: [] };
      case "ListTasks":
        expect(request.cluster).toBe(clusterArn);
        expect(["RUNNING", "STOPPED"]).toContain(request.desiredStatus);
        return { taskArns: [] };
      default:
        throw new Error("Unexpected fixture read");
    }
  };
  return { stack, members, template: phase.template, read };
}

function candidate() {
  const base = foundation();
  const release = `aws-${nonce}`;
  const secretVersion = "33333333-3333-4333-8333-333333333333";
  const imageDigest = `sha256:${"b".repeat(64)}`;
  const phase = renderAwsStackPhase(input, {
    phase: "candidate",
    candidate: { release, imageDigest, secretVersion, secretKeys: ["WORKFLOW_POSTGRES_URL", "EVE_AUTH_TOKEN"], entrySource, connectivitySource },
  });
  if (phase.phase !== "candidate") throw new Error("Expected the candidate");
  const { ServiceDefinition, MigrationDefinition } = phase.template.Resources;
  const withInit = (resource: typeof ServiceDefinition) => {
    const properties = resource?.Properties;
    if (!properties || typeof properties !== "object" || !("ContainerDefinitions" in properties) ||
        !Array.isArray(properties.ContainerDefinitions)) throw new Error("Expected a container definition");
    return { ...resource, Properties: {
      ...properties, ContainerDefinitions: properties.ContainerDefinitions.map((container: object) =>
        ({ ...container, LinuxParameters: { InitProcessEnabled: true } })),
    } };
  };
  const template: AwsCfnTemplate = {
    ...phase.template, Resources: {
      ...phase.template.Resources, ServiceDefinition: withInit(ServiceDefinition), MigrationDefinition: withInit(MigrationDefinition),
    },
  };
  const outputs = {
    ...base.stack.outputs, ServiceArn: serviceArn, ServiceTaskDefinitionArn: serviceDefinitionArn,
    ConnectivityTaskDefinitionArn: `${scope}task-definition/${names.connectivityFamily}:1`,
    MigrationTaskDefinitionArn: `${scope}task-definition/${names.migrationFamily}:1`,
    RepositoryUri: `123456789012.dkr.ecr.us-east-1.amazonaws.com/${names.repository}`,
    ExecutionRoleArn: `arn:aws:iam::123456789012:role/${names.executionRole}`,
    TaskRoleArn: `arn:aws:iam::123456789012:role/${names.taskRole}`,
    FileSystemId: "fs-11223344", AccessPointId: "fsap-11223344", LogGroupName: names.logGroup,
    RuntimeSecretArn: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${names.secret}-abcdef`,
    TargetGroupArn: `arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/${names.targetGroup}/aaaabbbbccccdddd`,
    TaskSecurityGroupId: "sg-55667788",
  };
  const stack: AwsStack = { ...base.stack, status: "UPDATE_COMPLETE", outputs };
  const members = {
    ...base.members, Service: member("Service", "AWS::ECS::Service", serviceArn),
    ServiceDefinition: member("ServiceDefinition", "AWS::ECS::TaskDefinition", serviceDefinitionArn),
    ConnectivityDefinition: member("ConnectivityDefinition", "AWS::ECS::TaskDefinition", outputs.ConnectivityTaskDefinitionArn),
    MigrationDefinition: member("MigrationDefinition", "AWS::ECS::TaskDefinition", outputs.MigrationTaskDefinitionArn),
  };
  const definition = (mode: "serve" | "probe" | "migrate", family: string, name: string, revision: number) => {
    const serving = mode === "serve";
    const container = {
      name, image: `${outputs.RepositoryUri}@${imageDigest}`, essential: true, workingDirectory: "/workspace", cpu: 0,
      entryPoint: ["node", "--input-type=commonjs", "-e", mode === "probe" ? connectivitySource : entrySource, "--"],
      command: [mode], stopTimeout: 30, readonlyRootFilesystem: false, privileged: false, environment: [], volumesFrom: [],
      links: [], environmentFiles: [], dnsServers: [], dnsSearchDomains: [], extraHosts: [], dockerSecurityOptions: [],
      dockerLabels: {}, ulimits: [], systemControls: [], credentialSpecs: [], restartPolicy: { enabled: false },
      ...(mode === "probe" ? {} : { linuxParameters: { devices: [], initProcessEnabled: true, tmpfs: [] } }),
      secrets: (serving ? ["WORKFLOW_POSTGRES_URL", "EVE_AUTH_TOKEN"] : ["WORKFLOW_POSTGRES_URL"])
        .map((key) => ({ name: key, valueFrom: `${outputs.RuntimeSecretArn}:${key}::${secretVersion}` })),
      portMappings: serving ? [{ containerPort: 8080, hostPort: 8080, protocol: "tcp" }] : [],
      mountPoints: serving ? [{ sourceVolume: "sessions", containerPath: "/workspace/.eve/sandbox-cache/just-bash/sessions" }] : [],
      logConfiguration: {
        logDriver: "awslogs", options: { "awslogs-group": names.logGroup, "awslogs-region": input.config.region, "awslogs-stream-prefix": name },
        secretOptions: [],
      },
    };
    return {
      taskDefinitionArn: `${scope}task-definition/${family}:${revision}`, family, revision, status: "ACTIVE",
      requiresCompatibilities: ["FARGATE"], networkMode: "awsvpc", runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
      cpu: "256", memory: "512", executionRoleArn: outputs.ExecutionRoleArn, registeredAt: creationTime,
      containerDefinitions: [container], placementConstraints: [], compatibilities: ["EC2", "FARGATE"], registeredBy: "AWS CloudFormation",
      requiresAttributes: [{ name: "ecs.capability.execution-role-awslogs" }, { name: "com.amazonaws.ecs.capability.task-eni" }],
      ...(serving ? {
        taskRoleArn: outputs.TaskRoleArn,
        volumes: [{
          name: "sessions", configuredAtLaunch: false,
          efsVolumeConfiguration: {
            fileSystemId: outputs.FileSystemId, rootDirectory: "/", transitEncryption: "ENABLED",
            authorizationConfig: { accessPointId: outputs.AccessPointId, iam: "ENABLED" },
          },
        }],
      } : { volumes: [] }),
    };
  };
  const serving = definition("serve", names.serviceFamily, "eve", 2);
  const definitions = [
    [serving, "service"], [definition("probe", names.connectivityFamily, "connectivity", 1), "connectivity"],
    [definition("migrate", names.migrationFamily, "migration", 1), "migration"],
  ] as const;
  const deploymentArn = `${scope}service-deployment/${names.cluster}/${names.service}/example-deployment`;
  const serviceRevisionArn = `${scope}service-revision/${names.cluster}/${names.service}/12345678`;
  const deployment = { serviceDeploymentArn: deploymentArn, serviceArn, clusterArn, status: "SUCCESSFUL" };
  const service = {
    serviceArn, serviceName: names.service, clusterArn, status: "ACTIVE", createdAt: creationTime, tags: tags("service"),
    taskDefinition: serviceDefinitionArn, desiredCount: 0, pendingCount: 0, runningCount: 0, launchType: "FARGATE",
    platformVersion: "1.4.0", platformFamily: "Linux", schedulingStrategy: "REPLICA", availabilityZoneRebalancing: "DISABLED",
    deploymentController: { type: "ECS" },
    deploymentConfiguration: {
      minimumHealthyPercent: 0, maximumPercent: 100, strategy: "ROLLING",
      deploymentCircuitBreaker: {
        enable: true, rollback: false, resetOnHealthyTask: true, thresholdConfiguration: { type: "BOUNDED_PERCENT", value: 50 },
      } satisfies DeploymentCircuitBreaker,
    },
    resourceManagementType: "CUSTOMER" satisfies Service["resourceManagementType"],
    enableECSManagedTags: false, enableExecuteCommand: false, propagateTags: "TASK_DEFINITION",
    networkConfiguration: { awsvpcConfiguration: {
      assignPublicIp: "ENABLED", subnets: [...input.config.subnets].reverse(), securityGroups: ["sg-11223344", outputs.TaskSecurityGroupId],
    } },
    loadBalancers: [{ containerName: "eve", containerPort: 8080, targetGroupArn: outputs.TargetGroupArn }],
    deployments: [{
      id: "ecs-svc/12345678", status: "PRIMARY", taskDefinition: serviceDefinitionArn, rolloutState: "COMPLETED",
      runningCount: 0, pendingCount: 0, desiredCount: 0,
    }],
    currentServiceDeployment: deploymentArn,
    currentServiceRevisions: [{ arn: serviceRevisionArn, requestedTaskCount: 0, pendingTaskCount: 0, runningTaskCount: 0 }],
  };
  const read: AwsRead = async (action, request) => {
    switch (action) {
      case "ListServices":
        return { serviceArns: [serviceArn] };
      case "ListTaskDefinitions":
        expect(request.status).toBe("ACTIVE");
        return { taskDefinitionArns: definitions.filter(([item]) => item.family === request.familyPrefix).map(([item]) => item.taskDefinitionArn) };
      case "DescribeTaskDefinition": {
        const entry = definitions.find(([item]) => item.taskDefinitionArn === request.taskDefinition);
        if (!entry) throw new Error("Unexpected task definition");
        expect(request.include).toEqual(["TAGS"]);
        return { taskDefinition: entry[0], tags: tags(entry[1], release) };
      }
      case "DescribeServices":
        expect(request).toEqual({ cluster: clusterArn, services: [serviceArn], include: ["TAGS"] });
        return { services: [service] };
      case "DescribeScalableTargets":
        expect(request).toEqual({
          ServiceNamespace: "ecs", ScalableDimension: "ecs:service:DesiredCount", ResourceIds: [`service/${names.cluster}/${names.service}`],
        });
        return { ScalableTargets: [] };
      case "ListServiceDeployments":
        expect(request).toEqual({ cluster: clusterArn, service: serviceArn });
        return { serviceDeployments: [{ ...deployment, targetServiceRevisionArn: serviceRevisionArn }] };
      case "DescribeServiceDeployments":
        expect(request).toEqual({ serviceDeploymentArns: [deploymentArn] });
        return { serviceDeployments: [{ ...deployment, targetServiceRevision: { arn: serviceRevisionArn } }] };
      default:
        return base.read(action, request);
    }
  };
  return { stack, template, members, read, service, serving, deployment, release };
}

function describedTask(overrides: AwsData = {}): AwsData {
  return { taskArn, clusterArn, taskDefinitionArn: serviceDefinitionArn, desiredStatus: "STOPPED", lastStatus: "STOPPING", ...overrides };
}

test("proves the exact cluster and both task inventories before accepting a foundation", async () => {
  const { stack, template, members, read } = foundation();
  const spy = vi.fn(read);
  await expect(verifyAwsEcs(input, stack, template, members, spy)).resolves.toEqual({
    resources: [{ ...members.Cluster, parentId: stack.id, configuration: expect.stringMatching(/^[a-f0-9]{64}$/u) }],
    clusterArn, definitions: {}, tasks: [],
  });
  expect(spy).toHaveBeenCalledWith("ListTasks", { cluster: clusterArn, desiredStatus: "RUNNING" });
  expect(spy).toHaveBeenCalledWith("ListTasks", { cluster: clusterArn, desiredStatus: "STOPPED" });
});

test.each([
  { serviceArns: [`${scope}service/other-cluster/${names.service}`] },
  { serviceArns: [], nextToken: 9 },
  {},
])("refuses a malformed, partial or out-of-cluster service page", async (reply) => {
  const { stack, template, members, read } = foundation();
  await expect(verifyAwsEcs(input, stack, template, members, (action, request) =>
    action === "ListServices" ? Promise.resolve(reply) : read(action, request))).rejects.toMatchObject(ownershipError);
});

test("reads both task filters to completion, keeping a known task in STOPPING until ECS proves it stopped", async () => {
  const { stack, template, members, read } = foundation();
  const spy = vi.fn<AwsRead>(async (action, request) => {
    if (action === "ListTasks" && request.desiredStatus === "RUNNING") {
      return request.nextToken === undefined ? { taskArns: [], nextToken: "more-running" } : { taskArns: [taskArn] };
    }
    if (action === "ListTasks" && request.desiredStatus === "STOPPED") {
      return request.nextToken === undefined ? { taskArns: [taskArn], nextToken: "more-stopped" } : { taskArns: [] };
    }
    if (action === "DescribeTasks") {
      expect(request).toEqual({ cluster: clusterArn, tasks: [taskArn], include: ["TAGS"] });
      return { tasks: [describedTask()] };
    }
    return read(action, request);
  });
  const evidence = await verifyAwsEcs(input, stack, template, members, spy);
  expect(evidence.tasks).toEqual([describedTask()]);
  expect(spy).toHaveBeenCalledWith("ListTasks", { cluster: clusterArn, desiredStatus: "RUNNING", nextToken: "more-running" });
  expect(spy).toHaveBeenCalledWith("ListTasks", { cluster: clusterArn, desiredStatus: "STOPPED", nextToken: "more-stopped" });
});

test.each([
  { tasks: [] },
  { tasks: [describedTask(), describedTask()] },
  { tasks: [describedTask({ taskArn: taskArn.replace(/a$/u, "b") })] },
  { tasks: [describedTask({ clusterArn: `${scope}cluster/other` })] },
  { tasks: [describedTask()], failures: [{ arn: taskArn.replace(/a$/u, "b"), reason: "MISSING" }] },
])("refuses an ambiguous exact task description", async (reply) => {
  await expect(readAwsTasks(async () => reply, clusterArn, [taskArn])).rejects.toMatchObject(ownershipError);
});

test("refuses a foreign task request without reading AWS or accepting a wrong-ID NotFound", async () => {
  const read = vi.fn<AwsRead>(async () => {
    throw new AwsRequestFailure({ name: "ClusterNotFoundException", message: "fixture-do-not-print: arn:aws:ecs:us-east-1:123456789012:cluster/other" });
  });
  await expect(readAwsTasks(read, clusterArn, [taskArn.replace(names.cluster, "other")])).rejects.toMatchObject(ownershipError);
  expect(read).not.toHaveBeenCalled();
  await expect(readAwsTasks(read, clusterArn, [taskArn])).rejects.toMatchObject({
    ...ownershipError, message: expect.not.stringContaining("fixture-do-not-print"),
  });
});

test("accepts AWS defaults while independently proving the three pinned definitions and stable service", async () => {
  const { stack, template, members, read } = candidate();
  const result = await verifyAwsEcs(input, stack, template, members, read);
  expect(result.service).toMatchObject({ serviceArn, pendingCount: 0, runningCount: 0, stable: true });
  expect(result.definitions).toEqual({
    ServiceDefinition: serviceDefinitionArn, ConnectivityDefinition: stack.outputs.ConnectivityTaskDefinitionArn,
    MigrationDefinition: stack.outputs.MigrationTaskDefinitionArn,
  });
  expect(result.resources).toContainEqual({
    ...members.ServiceDefinition, parentId: stack.id, birth: { createdAt: creationTime.toISOString() },
    configuration: expect.stringMatching(/^[a-f0-9]{64}$/u),
  });
});

test.each([
  ["a different entry", { EdenEntry: { Source: { Value: `${entrySource} ` } } }, driftError, "does not match the committed workload configuration"],
  ["an empty entry", { EdenEntry: { Source: { Value: "" } } }, ownershipError, "unresolved stack mapping"],
  ["no entry mapping", {}, ownershipError, "unresolved stack mapping"],
  ["no mappings section", undefined, ownershipError, "unresolved stack mapping"],
] as const)("refuses %s in the committed template", async (_label, mappings, code, message) => {
  const { stack, template, members, read } = candidate();
  const changed = { ...template };
  if (mappings === undefined) delete changed.Mappings;
  else changed.Mappings = mappings;
  await expect(verifyAwsEcs(input, stack, changed, members, read)).rejects.toMatchObject({ ...code, message: expect.stringContaining(message) });
});

test.each([
  ["a tmpfs mount", { tmpfs: [{ containerPath: "/tmp", size: 64 }] }],
  ["a device", { devices: [{ hostPath: "/dev/null", containerPath: "/dev/null" }] }],
  ["an enabled init with devices left in", { devices: [{ hostPath: "/dev/zero", containerPath: "/dev/zero" }], initProcessEnabled: true }],
] as const)("refuses %s the template did not commit", async (_label, patch) => {
  const { stack, template, members, read, serving, release } = candidate();
  const [container] = serving.containerDefinitions;
  const changed = { ...serving, containerDefinitions: [{ ...container, linuxParameters: { ...container.linuxParameters, ...patch } }] };
  await expect(verifyAwsEcs(input, stack, template, members, (action, request) =>
    action === "DescribeTaskDefinition" ? Promise.resolve({ taskDefinition: changed, tags: tags("service", release) }) : read(action, request)))
    .rejects.toMatchObject({ ...driftError, message: expect.stringContaining("task definition") });
});

test("does not infer stability from matching task counts when ECS reports an active deployment", async () => {
  const { stack, template, members, read, deployment } = candidate();
  const result = await verifyAwsEcs(input, stack, template, members, async (action, request) =>
    action === "DescribeServiceDeployments"
      ? { serviceDeployments: [{ ...deployment, status: "IN_PROGRESS",
        targetServiceRevision: { arn: `${scope}service-revision/${names.cluster}/${names.service}/12345678` } }] }
      : read(action, request));
  expect(result.service).toMatchObject({
    desiredCount: 0, runningCount: 0, pendingCount: 0, stable: false, serviceDeployments: [{ status: "IN_PROGRESS" }],
  });
});

test.each([
  { resourceManagementType: "ECS" },
  { resourceManagementType: "fixture-do-not-print" },
  { deploymentConfiguration: { deploymentCircuitBreaker: { thresholdConfiguration: { type: "COUNT", value: 50 } } } },
  { deploymentConfiguration: { deploymentCircuitBreaker: { thresholdConfiguration: { type: "BOUNDED_PERCENT", value: 51 } } } },
  { deploymentConfiguration: { deploymentCircuitBreaker: { thresholdConfiguration: { type: "BOUNDED_PERCENT" } } } },
  { deploymentConfiguration: { deploymentCircuitBreaker: { thresholdConfiguration: { type: "BOUNDED_PERCENT", value: 50, unknown: true } } } },
])("refuses a nondefault ECS management or failure threshold configuration", async (patch) => {
  const { stack, template, members, read, service } = candidate();
  const changed = patch.deploymentConfiguration === undefined ? { ...service, ...patch } : {
    ...service, deploymentConfiguration: { ...service.deploymentConfiguration,
      deploymentCircuitBreaker: { ...service.deploymentConfiguration.deploymentCircuitBreaker,
        ...patch.deploymentConfiguration.deploymentCircuitBreaker } },
  };
  await expect(verifyAwsEcs(input, stack, template, members, (action, request) =>
    action === "DescribeServices" ? Promise.resolve({ services: [changed] }) : read(action, request)))
    .rejects.toMatchObject({ ...driftError, message: expect.not.stringContaining("fixture-do-not-print") });
});

test("records an in-progress drain rather than treating the service's running count as configuration drift", async () => {
  const { stack, template, members, read, service } = candidate();
  const result = await verifyAwsEcs(input, stack, template, members, async (action, request) =>
    action === "DescribeServices"
      ? { services: [{ ...service, runningCount: 1, deployments: service.deployments.map((deployment) => ({
        ...deployment, runningCount: 1, rolloutState: "IN_PROGRESS",
      })) }] }
      : read(action, request));
  expect(result.service).toMatchObject({ desiredCount: 0, runningCount: 1, pendingCount: 0, stable: false });
});

test("refuses an external scaling target found on a later page", async () => {
  const { stack, template, members, read } = candidate();
  await expect(verifyAwsEcs(input, stack, template, members, async (action, request) => {
    if (action !== "DescribeScalableTargets") return read(action, request);
    return request.NextToken === undefined
      ? { ScalableTargets: [], NextToken: "page-two" }
      : { ScalableTargets: [{
        ResourceId: `service/${names.cluster}/${names.service}`, ServiceNamespace: "ecs", ScalableDimension: "ecs:service:DesiredCount",
      }] };
  })).rejects.toMatchObject(driftError);
});

test.each([
  { privileged: true },
  { linuxParameters: { initProcessEnabled: false } },
  { linuxParameters: { initProcessEnabled: true, capabilities: { add: ["SYS_ADMIN"] } } },
  { entryPoint: ["fixture-do-not-print"] },
  { secrets: [{ name: "WORKFLOW_POSTGRES_URL", valueFrom: "fixture-do-not-print" }] },
])("refuses task-definition drift without returning the unexpected workload values", async (patch) => {
  const { stack, template, members, read, serving } = candidate();
  await expect(verifyAwsEcs(input, stack, template, members, async (action, request) => {
    const reply = await read(action, request);
    if (action !== "DescribeTaskDefinition" || request.taskDefinition !== serviceDefinitionArn) return reply;
    return { ...reply, taskDefinition: { ...serving, containerDefinitions: [{ ...serving.containerDefinitions[0], ...patch }] } };
  })).rejects.toMatchObject({ ...driftError, message: expect.not.stringContaining("fixture-do-not-print") });
});

test("refuses runtime container overrides even when the task identity is correct", async () => {
  await expect(readAwsTasks(async () => ({
    tasks: [describedTask({
      containers: [{ name: "eve" }],
      overrides: { containerOverrides: [{ name: "eve", environment: [{ name: "EVE_AUTH_TOKEN", value: "fixture-do-not-print" }] }] },
    })],
  }), clusterArn, [taskArn])).rejects.toMatchObject({ ...driftError, message: expect.not.stringContaining("fixture-do-not-print") });
});

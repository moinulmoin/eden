import { createHash } from "node:crypto";
import type { CertificateDetail } from "@aws-sdk/client-acm";
import type { ListTagsForResourceResponse as EcrTags, InitiateLayerUploadResponse } from "@aws-sdk/client-ecr";
import type { DeploymentCircuitBreaker, Service } from "@aws-sdk/client-ecs";

import { AwsRequestFailure, type AwsApi, type AwsClock, type AwsData, type AwsRead } from "../../src/eve-aws-api.js";
import type { AwsConfig } from "../../src/eve-aws-config.js";
import { awsFailure, awsProjectId, awsResourceNames, awsTags, type AwsSelector } from "../../src/eve-aws-contract.js";
import type { AwsArchive } from "../../src/eve-aws-registry.js";
import { awsArn } from "../../src/eve-aws-stack.js";
import type { AwsCfnTemplate } from "../../src/eve-aws-template.js";
import { awsInfrastructureFixture } from "./aws-infrastructure.js";

export const transactionConfig: AwsConfig = {
  account: "123456789012", region: "us-east-1", vpc: "vpc-01234567", subnets: ["subnet-01234567", "subnet-89abcdef"],
  hostname: "example.eden.test", dbSecurityGroup: "sg-ffffeeee",
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/11111111-1111-4111-8111-111111111111",
};

const born = new Date("2026-12-03T12:00:00.000Z");
const mediaType = "application/vnd.docker.distribution.manifest.v2+json";
const digest = (bytes: string | Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function transactionArchive(release: string): AwsArchive {
  const blobs = [Buffer.from('{"architecture":"amd64","os":"linux"}'), Buffer.from(release)].map((blob) => ({
    digest: digest(blob), size: blob.byteLength, async read(offset: number, length: number) { return blob.subarray(offset, offset + length); },
  }));
  const [config, layer] = blobs;
  const descriptor = ({ digest, size }: (typeof blobs)[number], mediaType: string) => ({ mediaType, digest, size });
  const manifest = JSON.stringify({ schemaVersion: 2, mediaType,
    config: descriptor(config!, "application/vnd.docker.container.image.v1+json"),
    layers: [descriptor(layer!, "application/vnd.docker.image.rootfs.diff.tar.gzip")],
  });
  return { manifest, configDigest: config!.digest, digest: digest(manifest), blobs };
}

const fail = (name: string, message: string): never => { throw new AwsRequestFailure({ name, message }); };
const as = (value: unknown) => value as AwsData;
const array = (value: unknown) => value as AwsData[];
// The members ECS returns for every Fargate task definition (shape read from a live DescribeTaskDefinition on
// 2026-12-19): empty lists and defaults the template does not name, including devices and tmpfs under LinuxParameters.
const awsTaskDefinition = (native: AwsData): AwsData => ({
  placementConstraints: [], compatibilities: ["EC2", "FARGATE"], registeredBy: "AWS CloudFormation",
  requiresAttributes: ["ecs.capability.execution-role-awslogs", "com.amazonaws.ecs.capability.ecr-auth", "ecs.capability.container-restart-policy",
    "com.amazonaws.ecs.capability.task-iam-role", "com.amazonaws.ecs.capability.task-eni", "com.amazonaws.ecs.capability.logging-driver.awslogs",
    "ecs.capability.execution-role-ecr-pull", "com.amazonaws.ecs.capability.secrets.asm.environment-variables"].map((name) => ({ name })),
  ...native,
  containerDefinitions: array(native.containerDefinitions).map((raw) => {
    const container = as(raw);
    return {
      cpu: 0, links: [], portMappings: [], mountPoints: [], environmentFiles: [], volumesFrom: [], dnsServers: [], dnsSearchDomains: [],
      extraHosts: [], dockerSecurityOptions: [], dockerLabels: {}, ulimits: [], systemControls: [], credentialSpecs: [], restartPolicy: { enabled: false },
      ...container,
      ...(container.linuxParameters === undefined ? {} : { linuxParameters: { devices: [], tmpfs: [], ...as(container.linuxParameters) } }),
      ...(container.logConfiguration === undefined ? {} : { logConfiguration: { ...as(container.logConfiguration), secretOptions: [] } }),
    };
  }),
});
const newest = <T>(values: readonly T[]) => values.at(-1)!;
const tagFields = (tags: Readonly<Record<string, string>>) => Object.entries(tags).map(([key, value]) => ({ key, value }));
const matches = (filter: unknown, ...values: string[]) =>
  filter === undefined || values.some((value) => Array.isArray(filter) ? filter.includes(value) : filter === value);
type BeforeWrite = (phase: string, action: string, input: AwsData) => Promise<void>;
type AfterWrite = (phase: string, action: string, request: AwsData, reply: AwsData) => void | Promise<void>;

function describeEcs(ids: unknown, key: string, find: (id: string) => AwsData | undefined): AwsData {
  const rows: AwsData[] = [];
  const failures: AwsData[] = [];
  for (const arn of ids as string[]) {
    const row = find(arn);
    if (row === undefined) failures.push({ arn, reason: "MISSING" });
    else rows.push(row);
  }
  return { [key]: rows, failures };
}

export function awsTransactionFixture(selector: AwsSelector, config = transactionConfig) {
  const identity = { environment: selector.environment, name: selector.name, projectId: awsProjectId(selector.projectRoot),
    instance: "11111111-1111-4111-8111-111111111111" };
  let names = awsResourceNames(identity);
  const arn = (service: string, path: string) => awsArn(config, service, path);
  const ecsArns = () => ({
    clusterArn: arn("ecs", `cluster/${names.cluster}`), serviceArn: arn("ecs", `service/${names.cluster}/${names.service}`),
  });
  let { clusterArn, serviceArn } = ecsArns();
  const repositoryArn = arn("ecr", `repository/${names.repository}`);
  const repositoryUri = `${config.account}.dkr.ecr.${config.region}.amazonaws.com/${names.repository}`;
  let secretArn = arn("secretsmanager", `secret:${names.secret}-abc123`);
  const registry = { registryId: config.account, repositoryName: names.repository };
  let ordinal = 0;
  let created = born;
  let nonce = "22222222-2222-4222-8222-222222222222";
  const infrastructure = (serving = false) => awsInfrastructureFixture({ config, identity }, nonce, serving, { ordinal: ordinal || 1, created });
  let infra = infrastructure();
  // Destroyed or rolled-back stacks: still readable by exact ARN as DELETE_COMPLETE with their last member inventory,
  // their Retain members still listed until the operator removes them.
  const deleted: (typeof infra & {
    nonce: string; members: AwsData[]; retainedRemoved: "none" | "log group" | "all";
  })[] = [];
  let time = +born;
  let desired = 0;
  let status = "MISSING";
  // Like real AWS: DisableRollback is kept as a stack property from the create and refuses replacement updates afterwards.
  let disableRollback = false;
  const memberStatus: Record<string, string> = {};
  let sequence = 0;
  let revision = 0;
  // Whether the stack holds the ECS service: a first-deploy candidate rollback leaves the foundation without it.
  let serviceLive = false;
  let settleAt = 0;
  let template: AwsCfnTemplate | undefined;
  let policy: string | undefined;
  let taskId = 0;
  let currentServiceTask: AwsData | undefined;
  let uploadId = 0;
  const layers = new Map<string, number>();
  const parts = new Map<string, number>();
  const images = new Map<string, { imageDigest: string; imageManifest: string }>();
  const versions: string[] = [];
  const events: AwsData[] = [];
  const tasks = new Map<string, AwsData>();
  const definitions = new Map<string, { native: AwsData; tags: AwsData[] }>();
  const taskEnis = new Map<string, { id: string; ip: string; stoppedAt: number | undefined }>();
  let currentDefs: Record<string, string> = {};
  const writes: { phase: string; action: string; request: AwsData; time: number }[] = [];
  const reads: { action: string; request: AwsData }[] = [];
  const fixtureErrors: string[] = [];
  const control = {
    lose: new Set<string>(), drop: new Set<string>(), wrongScope: false, reusedStack: false, failConnectivity: 0, failMigration: 0,
    drainDelay: 0, provisionerRoleId: "AROA11112222333344445",
    mutation: undefined as BeforeWrite | undefined, afterWrite: undefined as AfterWrite | undefined,
    readback: undefined as ((action: string, request: AwsData, original: () => Promise<AwsData>) => Promise<AwsData>) | undefined,
    // Like real AWS: a load balancer's node interfaces are created and attached after CREATE_COMPLETE. The hook says
    // how the second one appears on each DescribeNetworkInterfaces read; undefined means both attached (the default).
    albEniSettle: undefined as (() => "missing" | "available" | "attached") | undefined,
    // Like real AWS: Fargate leaves a stopped task's interface in the task group for about three minutes. The hook forces the
    // phase a task's interface is in on each read; undefined means the captured lifecycle (attached 34 s after the stop, detached
    // and available for 8 s, then in use with no attachment until 3 min, then gone).
    taskEniPhase: undefined as ((taskArn: string) => "attached" | "detached" | "leftover" | "gone" | undefined) | undefined,
    // Like real AWS with rollback enabled: a candidate update whose replacements fail rolls back ("candidate"), ends
    // UPDATE_ROLLBACK_FAILED ("candidate-failed") or stays rolling back ("candidate-stuck"); an activation whose service
    // update fails rolls back ("activate"); a first create whose service fails rolls back ("create"). The stack policy an
    // update set stays, as CloudFormation keeps it.
    rollback: undefined as "candidate" | "candidate-failed" | "candidate-stuck" | "create" | "create-stuck" | "activate" | undefined,
  };

  const selected = () => status !== "MISSING" && status !== "DELETE_COMPLETE";
  const births = () => selected() ? [...deleted, infra] : deleted;
  const withLogGroups = () => births().filter((item) => !("retainedRemoved" in item) || item.retainedRemoved === "none");
  const withFileSystems = () => births().filter((item) => !("retainedRemoved" in item) || item.retainedRemoved !== "all");
  const matchesStack = (id: unknown) => selected() && (id === names.stack || id === infra.stack.id);
  const noStack = (id: unknown) => fail("ValidationError", `Stack with id ${id} does not exist`);
  const physical = () => ({ ...infra.ids, Repository: names.repository, Cluster: clusterArn, ExecutionRole: names.executionRole,
    RuntimeSecret: secretArn, TaskMountPolicy: `eden-sessions|${names.taskRole}`, ...(serviceLive ? { Service: serviceArn } : {}), ...currentDefs });
  const bindings = () => ({
    ...physical(), OperationNonce: nonce, DesiredCount: desired,
    "Repository.Arn": repositoryArn, "Repository.RepositoryUri": repositoryUri, "Cluster.Arn": clusterArn,
    "ExecutionRole.Arn": arn("iam", `role/${names.executionRole}`), "TaskRole.Arn": arn("iam", `role/${names.taskRole}`),
    "FileSystem.Arn": arn("elasticfilesystem", `file-system/${infra.ids.FileSystem}`),
    "AccessPoint.Arn": arn("elasticfilesystem", `access-point/${infra.ids.AccessPoint}`),
    "Alb.DNSName": infra.albDns, "Service.ServiceArn": serviceArn,
  }) as AwsData;
  const propertyNames: Record<string, string> = { EFSVolumeConfiguration: "efsVolumeConfiguration", FilesystemId: "fileSystemId", IAM: "iam" };
  const resolve = (value: unknown, references: AwsData, native = false): unknown => {
    if (Array.isArray(value)) return value.map((entry) => resolve(entry, references, native));
    if (value === null || typeof value !== "object") return value;
    const item = as(value);
    if (typeof item.Ref === "string" || Array.isArray(item["Fn::GetAtt"])) {
      const key = typeof item.Ref === "string" ? item.Ref : (item["Fn::GetAtt"] as string[]).join(".");
      if (!Object.hasOwn(references, key)) throw Error(`Fixture reference is unknown: ${key}`);
      return references[key];
    }
    if (Array.isArray(item["Fn::Join"])) return (resolve(item["Fn::Join"][1], references, native) as string[]).join("");
    if (Array.isArray(item["Fn::FindInMap"])) {
      const [group, name, field] = item["Fn::FindInMap"] as string[];
      const found = as(as(as(template?.Mappings)[group])[name])[field];
      if (typeof found !== "string") throw new Error(`Fixture mapping is unknown: ${group}.${name}.${field}`);
      return found;
    }
    return Object.fromEntries(Object.entries(item).map(([key, entry]) => [
      native ? propertyNames[key] ?? key[0]!.toLowerCase() + key.slice(1) : key, resolve(entry, references, native),
    ]));
  };
  const tagList = (role: string) => tagFields(awsTags(identity, role));
  const newTask = (taskDefinitionArn: string, role: string, startedBy: string, group: string, exit = 0, requestTags?: AwsData[]) => {
    const service = role === "service";
    const definition = definitions.get(taskDefinitionArn)!;
    const release = definition.tags.find(({ key }) => key === "dev.eden.release")?.value as string;
    const imageDigest = String(array(definition.native.containerDefinitions)[0]?.image).split("@")[1];
    const taskArn = arn("ecs", `task/${names.cluster}/${(++taskId).toString(16).padStart(32, "0")}`);
    const eniId = `eni-${(0x12345678 + taskId).toString(16).padStart(8, "0")}`;
    const eniIp = `10.0.1.${11 + taskId}`;
    taskEnis.set(taskArn, { id: eniId, ip: eniIp, stoppedAt: service ? undefined : time });
    const task = {
      taskArn, taskDefinitionArn, clusterArn, group, startedBy, createdAt: new Date(time), launchType: "FARGATE", platformVersion: "1.4.0",
      tags: service ? tagFields(awsTags(identity, role, release)) : requestTags ?? [], desiredStatus: service ? "RUNNING" : "STOPPED",
      lastStatus: service ? "RUNNING" : "STOPPED",
      containers: [{ name: service ? "eve" : role, imageDigest, lastStatus: service ? "RUNNING" : "STOPPED", ...(service ? {} : { exitCode: exit }) }],
      attachments: [{ type: "ElasticNetworkInterface", status: service ? "ATTACHED" : "DELETED", details: [
        { name: "networkInterfaceId", value: eniId }, { name: "privateIPv4Address", value: eniIp },
      ] }],
    };
    tasks.set(taskArn, task);
    return task;
  };
  const eniPhase = (taskArn: string): "attached" | "detached" | "leftover" | "gone" => {
    const eni = taskEnis.get(taskArn);
    if (eni === undefined) return "gone";
    return control.taskEniPhase?.(taskArn) ?? (eni.stoppedAt === undefined ? "attached"
      : time < eni.stoppedAt + 34_000 ? "attached" : time < eni.stoppedAt + 42_000 ? "detached" : time < eni.stoppedAt + 186_000 ? "leftover" : "gone");
  };
  const taskInterfaces = () => [...taskEnis].map(([taskArn, { id, ip }]) => ({ phase: eniPhase(taskArn), eni: infra.taskInterface(id, ip, "attached") }))
    .filter(({ phase }) => phase !== "gone")
    .map(({ phase, eni }) => phase === "attached" ? eni : { ...eni, Status: phase === "detached" ? "available" : "in-use",
      ...(phase === "detached" ? { Attachment: { ...as(eni.Attachment), Status: "detached" } } : { Attachment: undefined }) });
  const stopped = () => {
    if (currentServiceTask?.desiredStatus === "STOPPED" && time >= settleAt) {
      const eni = taskEnis.get(currentServiceTask.taskArn as string);
      if (eni !== undefined && eni.stoppedAt === undefined) eni.stoppedAt = time;
      as(array(currentServiceTask.attachments)[0]).status = "DELETED";
      currentServiceTask.lastStatus = "STOPPED";
      array(currentServiceTask.containers)[0]!.lastStatus = "STOPPED";
      currentServiceTask = undefined;
      infra = infrastructure();
    }
  };
  const clock: AwsClock = { now: () => time, jitter: () => 0, async sleep(ms) { time += ms; stopped(); } };
  const enter = (committed: string, request: AwsData) => {
    sequence++;
    for (const id of Object.keys(memberStatus)) delete memberStatus[id];
    const { id: stackId } = infra.stack;
    const common = { StackId: stackId, ClientRequestToken: request.ClientRequestToken, ResourceType: "AWS::CloudFormation::Stack", PhysicalResourceId: stackId };
    events.unshift({ ...common, ResourceStatus: committed }, { ...common, ResourceStatus: committed.replace("_COMPLETE", "_IN_PROGRESS") });
    status = committed;
  };
  // Resource and stack events in the order CloudFormation emits them.
  const record = (request: AwsData, rows: [logicalId: string, type: string, status: string, reason: string][]) => {
    const { id: stackId } = infra.stack;
    for (const [LogicalResourceId, ResourceType, ResourceStatus, ResourceStatusReason] of rows) {
      events.unshift({
        StackId: stackId, ClientRequestToken: request.ClientRequestToken, LogicalResourceId, ResourceType, ResourceStatus, ResourceStatusReason,
        PhysicalResourceId: ResourceType === "AWS::CloudFormation::Stack" ? stackId : (physical() as AwsData)[LogicalResourceId] ?? "",
      });
    }
  };
  const stack = (status: string): [string, string, string, string] => ["eden", "AWS::CloudFormation::Stack", status, ""];
  const definitionsOf = (reason: string): [string, string, string, string][] =>
    ["ServiceDefinition", "ConnectivityDefinition", "MigrationDefinition"].map((id) => [id, "AWS::ECS::TaskDefinition", "UPDATE_FAILED", reason]);
  const versionMap = () => Object.fromEntries(versions.map((id, index) => [
    id, index === versions.length - 1 ? ["AWSCURRENT"] : index === versions.length - 2 ? ["AWSPREVIOUS"] : [],
  ]));
  const inCluster = (id: unknown, cluster: string) => id === cluster || id === cluster.split("/").at(-1);
  const listTasks = (request: AwsData) => [...tasks.values()].filter((row) => inCluster(request.cluster, String(row.clusterArn)) &&
    row.desiredStatus === (request.desiredStatus ?? "RUNNING") && matches(request.startedBy, String(row.startedBy)));
  const noRepository = (name: unknown, account = config.account) => fail("RepositoryNotFoundException",
    `The repository with name '${name}' does not exist in the registry with id '${account}'`);
  const noSecret = () => fail("ResourceNotFoundException", "Secrets Manager can't find the specified secret.");
  const requireSecret = (id: unknown) => {
    if (!selected() || (id !== names.secret && id !== secretArn)) noSecret();
  };
  const deploymentArn = () => serviceArn.replace(":service/", ":service-deployment/") + `/${sequence}`;
  const revisionArn = () => serviceArn.replace(":service/", ":service-revision/") + `/${revision}`;
  const mainRoute = "igw-11111111";
  const read: AwsRead = async (action, request) => {
    switch (action) {
      case "DescribeVpcs": return { Vpcs: [{ VpcId: config.vpc, OwnerId: config.account, State: "available" }] };
      case "DescribeSubnets": return { Subnets: config.subnets.map((SubnetId, i) => ({ SubnetId, VpcId: config.vpc,
        State: "available", CidrBlock: `10.0.${i + 1}.0/24`, AvailableIpAddressCount: 250,
        AvailabilityZone: `us-east-1${i === 0 ? "a" : "b"}`, AvailabilityZoneId: `use1-az${i + 1}` })) };
      case "DescribeVpcBlockPublicAccessOptions": return { VpcBlockPublicAccessOptions: {
        AwsAccountId: config.account, AwsRegion: config.region, State: "default-state", InternetGatewayBlockMode: "off", ExclusionsAllowed: "allowed",
      } };
      case "DescribeVpcBlockPublicAccessExclusions": return { VpcBlockPublicAccessExclusions: [] };
      case "DescribeRouteTables": return { RouteTables: [{ VpcId: config.vpc, RouteTableId: "rtb-11111111",
        Associations: [{ Main: true }], Routes: [{ DestinationCidrBlock: "0.0.0.0/0", GatewayId: mainRoute, State: "active" }] }] };
      case "DescribeInternetGateways": return { InternetGateways: [{ InternetGatewayId: mainRoute, Attachments: [{ VpcId: config.vpc, State: "available" }] }] };
      case "DescribeCertificate": return { Certificate: { CertificateArn: config.certificateArn, DomainName: config.hostname, Status: "ISSUED",
        Type: "AMAZON_ISSUED", ExtendedKeyUsages: [{ Name: "TLS_WEB_SERVER_AUTHENTICATION", OID: "1.3.6.1.5.5.7.3.1" }],
        SubjectAlternativeNames: [config.hostname], NotBefore: new Date(+born - 3600_000), NotAfter: new Date(+born + 86_400_000) } satisfies CertificateDetail };
      case "DescribeStacks": {
        const id = request.StackName;
        const reusedId = arn("cloudformation", `stack/${names.stack}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`);
        const reused = control.reusedStack && (id === names.stack || id === reusedId);
        if (!matchesStack(id) && !reused) {
          // Like real AWS: a deleted stack stays readable by its exact ARN as DELETE_COMPLETE; only its name is released.
          const gone = deleted.find(({ stack }) => stack.id === id);
          if (gone !== undefined) {
            return { Stacks: [{
              StackName: gone.stack.id.split("/").at(-2), StackId: gone.stack.id, StackStatus: "DELETE_COMPLETE", Outputs: [],
              Tags: Object.entries(gone.stack.tags).map(([Key, Value]) => ({ Key, Value })),
              Parameters: [{ ParameterKey: "OperationNonce", ParameterValue: gone.nonce }, { ParameterKey: "DesiredCount", ParameterValue: "0" }],
              ...(config.cfnRoleArn === undefined ? {} : { RoleARN: config.cfnRoleArn }),
            }] };
          }
          return noStack(id);
        }
        const outputs = Object.entries(template?.Outputs ?? {}).map(([OutputKey, output]) => ({
          OutputKey, OutputValue: String(resolve(output.Value, bindings())),
        }));
        return { Stacks: [{
          StackName: names.stack, StackId: reused ? reusedId : infra.stack.id,
          StackStatus: selected() ? status : "CREATE_COMPLETE", Tags: tagList("stack").map(({ key, value }) => ({ Key: key, Value: value })),
          Parameters: [{ ParameterKey: "OperationNonce", ParameterValue: nonce }, { ParameterKey: "DesiredCount", ParameterValue: String(desired) }],
          Outputs: outputs, ...(config.cfnRoleArn === undefined ? {} : { RoleARN: config.cfnRoleArn }),
        }] };
      }
      case "GetTemplate": return matchesStack(request.StackName) ? { TemplateBody: JSON.stringify(template) } : noStack(request.StackName);
      case "GetStackPolicy": return matchesStack(request.StackName) ? { StackPolicyBody: policy } : noStack(request.StackName);
      case "DescribeStackEvents": {
        const id = matchesStack(request.StackName) ? infra.stack.id : request.StackName;
        const scoped = events.filter((event) => event.StackId === id);
        if (scoped.length === 0) return noStack(request.StackName);
        return request.NextToken === undefined && scoped.length > 1
          ? { StackEvents: scoped.slice(0, 1), NextToken: "more-events" } : { StackEvents: scoped.slice(request.NextToken === undefined ? 0 : 1) };
      }
      case "ListStackResources": {
        if (matchesStack(request.StackName)) {
          return { StackResourceSummaries: Object.entries(template!.Resources).map(([LogicalResourceId, item]) => ({
            LogicalResourceId, PhysicalResourceId: (physical() as AwsData)[LogicalResourceId], ResourceType: item.Type,
            ResourceStatus: memberStatus[LogicalResourceId] ?? "CREATE_COMPLETE",
          })) };
        }
        // Like real AWS: a deleted stack's last inventory stays readable by exact ARN, Retain members DELETE_SKIPPED.
        const gone = deleted.find(({ stack }) => stack.id === request.StackName);
        return gone === undefined ? noStack(request.StackName) : { StackResourceSummaries: globalThis.structuredClone(gone.members) };
      }
      case "DescribeRepositories": {
        const [name = names.repository] = (request.repositoryNames as string[] | undefined) ?? [];
        const account = String(request.registryId ?? config.account);
        return selected() && name === names.repository && account === config.account
          ? { repositories: [{ ...registry, repositoryArn, repositoryUri, createdAt: created,
            imageTagMutability: "IMMUTABLE", encryptionConfiguration: { encryptionType: "AES256" } }] } : noRepository(name, account);
      }
      case "ECR:ListTagsForResource": return selected() && request.resourceArn === repositoryArn
        ? { tags: tagList("repository").map(({ key, value }) => ({ Key: key, Value: value })) } satisfies EcrTags : noRepository(request.resourceArn);
      case "GetLifecyclePolicy":
      case "GetRepositoryPolicy": {
        const kind = action === "GetLifecyclePolicy" ? "Lifecycle" : "Repository";
        return fail(`${kind}PolicyNotFoundException`, `${kind} policy does not exist for the repository with name '${names.repository}' in the registry with id '${config.account}'`);
      }
      case "ListImages": return { imageIds: [...images].map(([imageTag, image]) => ({ imageTag, imageDigest: image.imageDigest })) };
      case "BatchCheckLayerAvailability": {
        const [layerDigest] = request.layerDigests as string[];
        const layerSize = layers.get(layerDigest!);
        return { layers: [{ layerDigest, layerAvailability: layerSize === undefined ? "UNAVAILABLE" : "AVAILABLE", layerSize }], failures: [] };
      }
      case "BatchGetImage": {
        const [id] = array(request.imageIds);
        const entry = id?.imageTag === undefined ? [...images].find(([, row]) => row.imageDigest === id?.imageDigest)
          : [...images].find(([tag]) => tag === id.imageTag);
        return entry === undefined ? { images: [], failures: [{ imageId: id, failureCode: "ImageNotFound" }] } : {
          images: [{ ...registry, imageId: { imageTag: entry[0], imageDigest: entry[1].imageDigest },
            imageManifest: entry[1].imageManifest, imageManifestMediaType: mediaType }], failures: [],
        };
      }
      case "ListSecrets": {
        const filters = array(request.Filters ?? []);
        const included = filters.every(({ Key, Values }) => Key !== "name" || (Values as string[]).some((prefix) => names.secret.startsWith(prefix)));
        return { SecretList: selected() && included ? [{ Name: names.secret, ARN: secretArn }] : [] };
      }
      case "DescribeSecret":
        requireSecret(request.SecretId);
        return { ARN: secretArn, Name: names.secret, CreatedDate: created, Tags: tagList("runtime-secret").map(({ key, value }) => ({ Key: key, Value: value })),
          VersionIdsToStages: versionMap() };
      case "GetResourcePolicy":
        requireSecret(request.SecretId);
        return { ARN: secretArn, Name: names.secret };
      case "ListSecretVersionIds":
        requireSecret(request.SecretId);
        return { ARN: secretArn, Name: names.secret,
          Versions: Object.entries(versionMap()).map(([VersionId, VersionStages]) => ({ VersionId, VersionStages })) };
      case "GetRole": {
        const name = String(request.RoleName);
        if (config.cfnRoleArn !== undefined && name === config.cfnRoleArn.split("/").at(-1)) {
          return { Role: { RoleName: name, Arn: config.cfnRoleArn, RoleId: control.provisionerRoleId } };
        }
        const execution = name === names.executionRole;
        if (!selected() || (!execution && name !== names.taskRole)) return fail("NoSuchEntity", `The role with name ${name} cannot be found.`);
        const props = as(template?.Resources[execution ? "ExecutionRole" : "TaskRole"]?.Properties);
        const roleId = (ordinal === 1 ? "" : ordinal.toString(16).toUpperCase()).padStart(17, execution ? "E" : "T");
        return { Role: { RoleName: name, Arn: arn("iam", `role/${name}`), Path: "/", RoleId: `AROA${roleId}`,
          AssumeRolePolicyDocument: encodeURIComponent(JSON.stringify(props.AssumeRolePolicyDocument)),
          ...(props.PermissionsBoundary === undefined ? {} : { PermissionsBoundary: {
            PermissionsBoundaryType: "PermissionsBoundaryPolicy", PermissionsBoundaryArn: props.PermissionsBoundary,
          } }),
          Tags: (props.Tags as AwsData[]) } };
      }
      case "ListRolePolicies": return { PolicyNames: [request.RoleName === names.executionRole ? "eden-execution" : "eden-sessions"] };
      case "ListAttachedRolePolicies": return { AttachedPolicies: [] };
      case "ListInstanceProfilesForRole": return { InstanceProfiles: [] };
      case "GetRolePolicy": {
        const execution = request.RoleName === names.executionRole;
        const policy = execution ? array(as(template!.Resources.ExecutionRole!.Properties).Policies)[0]!.PolicyDocument
          : as(template!.Resources.TaskMountPolicy!.Properties).PolicyDocument;
        return { RoleName: request.RoleName, PolicyName: request.PolicyName, PolicyDocument: encodeURIComponent(JSON.stringify(resolve(policy, bindings()))) };
      }
      case "DescribeClusters": return describeEcs(request.clusters, "clusters", (id) => selected() && inCluster(id, clusterArn)
        ? { clusterArn, clusterName: names.cluster, status: "ACTIVE", tags: tagList("cluster") } : undefined);
      case "ListServices": return { serviceArns: selected() && serviceLive && inCluster(request.cluster, clusterArn) ? [serviceArn] : [] };
      case "ListTaskDefinitions": return { taskDefinitionArns: [...definitions].filter(([, { native }]) =>
        matches(request.familyPrefix, String(native.family)) && native.status === (request.status ?? "ACTIVE")).map(([arn]) => arn) };
      case "DescribeTaskDefinition": {
        const definition = definitions.get(String(request.taskDefinition));
        return definition === undefined ? fail("ClientException", "Unable to describe task definition.")
          : { taskDefinition: awsTaskDefinition(definition.native), tags: definition.tags };
      }
      case "DescribeServices": return describeEcs(request.services, "services", (id) => {
        if (!selected() || !serviceLive || !inCluster(request.cluster, clusterArn) || (id !== serviceArn && id !== names.service)) return undefined;
        const props = as(resolve(as(template!.Resources.Service!.Properties), bindings(), true));
        const { cluster, ...workload } = props;
        const deploymentConfiguration = as(workload.deploymentConfiguration);
        const deploymentCircuitBreaker = {
          enable: true, rollback: false, ...as(deploymentConfiguration.deploymentCircuitBreaker),
          resetOnHealthyTask: true, thresholdConfiguration: { type: "BOUNDED_PERCENT", value: 50 },
        } satisfies DeploymentCircuitBreaker;
        return {
          ...workload, serviceArn, clusterArn: cluster, status: "ACTIVE", createdAt: created, runningCount: desired, pendingCount: 0, tags: tagList("service"),
          deploymentConfiguration: { ...deploymentConfiguration, deploymentCircuitBreaker },
          resourceManagementType: "CUSTOMER" satisfies Service["resourceManagementType"],
          currentServiceDeployment: deploymentArn(), currentServiceRevisions: [{ arn: revisionArn(), requestedTaskCount: desired, runningTaskCount: desired, pendingTaskCount: 0 }],
          deployments: [{ id: "ecs-svc/1234", status: "PRIMARY", rolloutState: "COMPLETED", taskDefinition: currentDefs.ServiceDefinition,
            runningCount: desired, pendingCount: 0, desiredCount: desired }],
        };
      });
      case "DescribeScalableTargets": return { ScalableTargets: [] };
      case "ListServiceDeployments": return { serviceDeployments: selected() && serviceLive && inCluster(request.cluster, clusterArn) &&
        matches(request.service, serviceArn, names.service) ? [{
          serviceDeploymentArn: deploymentArn(), clusterArn, serviceArn, status: "SUCCESSFUL", targetServiceRevisionArn: revisionArn(),
        }] : [] };
      case "DescribeServiceDeployments": return describeEcs(request.serviceDeploymentArns, "serviceDeployments", (id) =>
        selected() && serviceLive && id === deploymentArn()
          ? { serviceDeploymentArn: id, clusterArn, serviceArn, status: "SUCCESSFUL", targetServiceRevision: { arn: revisionArn() } } : undefined);
      case "ListTasks": {
        const taskArns = listTasks(request).map((row) => row.taskArn);
        return taskArns.length > 1 && request.nextToken === undefined
          ? { taskArns: taskArns.slice(0, 1), nextToken: "more-tasks" } : { taskArns: taskArns.slice(request.nextToken === undefined ? 0 : 1) };
      }
      case "DescribeTasks": return describeEcs(request.tasks, "tasks", (id) => {
        const task = tasks.get(id);
        if (task === undefined || !inCluster(request.cluster, String(task.clusterArn))) return undefined;
        if (Array.isArray(request.include) && request.include.includes("TAGS")) return task;
        const untagged = { ...task };
        delete untagged.tags;
        return untagged;
      });
      case "DescribeLogGroups": return { logGroups: withLogGroups().flatMap((item) => item.responses.DescribeLogGroups.logGroups)
        .filter((log) => log.logGroupName.startsWith(String(request.logGroupNamePrefix ?? "")) &&
          matches(request.logGroupIdentifiers, log.logGroupName, log.logGroupArn)) };
      case "CloudWatchLogs:ListTagsForResource": {
        const item = withLogGroups().find(({ responses }) => responses.DescribeLogGroups.logGroups.some((log) => log.logGroupArn === request.resourceArn));
        return item?.responses[action] ?? fail("ResourceNotFoundException", "The log group does not exist.");
      }
      case "DescribeFileSystems": return { FileSystems: withFileSystems().flatMap((item) => item.responses.DescribeFileSystems.FileSystems
        .filter(({ FileSystemId }) => matches(request.FileSystemId, FileSystemId))
        .map((fs) => selected() && item === infra ? fs : { ...fs, NumberOfMountTargets: 0 })) };
      case "DescribeFileSystemPolicy": return withFileSystems().find(({ ids }) => ids.FileSystem === request.FileSystemId)?.responses[action]
        ?? fail("FileSystemNotFound", "The file system does not exist.");
      case "DescribeSecurityGroups": {
        if (String(request.GroupIds) === config.dbSecurityGroup) return { SecurityGroups: [{
          GroupId: config.dbSecurityGroup, OwnerId: config.account, VpcId: config.vpc, IpPermissions: [],
        }] };
        if (!selected()) return { SecurityGroups: [] };
        const groups = infra.responses.DescribeSecurityGroups.SecurityGroups;
        const filters = array(request.Filters ?? []);
        const reverse = filters.find(({ Name }) => Name === "ip-permission.group-id" || Name === "egress.ip-permission.group-id");
        const fields = { "group-id": "GroupId", "group-name": "GroupName", "vpc-id": "VpcId" } as const;
        if (reverse !== undefined) return groups.some(({ GroupId }) => matches(reverse.Values, GroupId))
          ? infra.read(action, request) : { SecurityGroups: [] };
        return { SecurityGroups: groups.filter((row) => matches(request.GroupIds, row.GroupId) &&
          filters.every(({ Name, Values }) => matches(Values, row[fields[Name as keyof typeof fields]]))) };
      }
      case "DescribeSecurityGroupRules": return { SecurityGroupRules: selected() ? infra.responses.DescribeSecurityGroupRules.SecurityGroupRules
        .filter((row) => matches(request.SecurityGroupRuleIds, row.SecurityGroupRuleId) &&
          array(request.Filters ?? []).every(({ Name, Values }) =>
            matches(Values, Name === "group-id" ? row.GroupId : row.SecurityGroupRuleId))) : [] };
      case "DescribeLoadBalancers": return { LoadBalancers: selected() ? infra.responses.DescribeLoadBalancers.LoadBalancers
        .filter((row) => matches(request.LoadBalancerArns, row.LoadBalancerArn) && matches(request.Names, row.LoadBalancerName)) : [] };
      case "DescribeTargetGroups": return { TargetGroups: selected() ? infra.responses.DescribeTargetGroups.TargetGroups
        .filter((row) => matches(request.TargetGroupArns, row.TargetGroupArn) && matches(request.Names, row.TargetGroupName) &&
          matches(request.LoadBalancerArn, ...row.LoadBalancerArns)) : [] };
      case "DescribeMountTargets": {
        if (!selected() || !matches(request.FileSystemId, infra.ids.FileSystem)) return { MountTargets: [] };
        if (request.MountTargetId !== undefined) return { MountTargets: [
          ...infra.responses.DescribeMountTargets.MountTargets, ...infra.responses.secondMount.MountTargets,
        ].filter(({ MountTargetId }) => request.MountTargetId === MountTargetId) };
        return infra.read(action, request);
      }
      case "DescribeAccessPoints": return { AccessPoints: selected() ? infra.responses.DescribeAccessPoints.AccessPoints
        .filter((row) => matches(request.FileSystemId, row.FileSystemId) && matches(request.AccessPointId, row.AccessPointId)) : [] };
      case "DescribeTargetHealth": {
        const reply = await infra.read(action, request);
        const servingEni = currentServiceTask === undefined ? undefined : taskEnis.get(currentServiceTask.taskArn as string);
        return servingEni === undefined ? reply : { ...reply, TargetHealthDescriptions: array(reply.TargetHealthDescriptions).map((row) =>
          ({ ...as(row), Target: { ...as(as(row).Target), Id: servingEni.ip } })) };
      }
      case "DescribeNetworkInterfaces": {
        const settle = control.albEniSettle?.();
        const all = [...infra.responses.DescribeNetworkInterfaces.NetworkInterfaces.filter((eni) => eni.NetworkInterfaceId !== infra.taskEni),
          ...taskInterfaces()];
        const second = all.filter((eni) => typeof eni.Description === "string" && eni.Description.startsWith("ELB "))
          .map((eni) => eni.NetworkInterfaceId)[1];
        return { NetworkInterfaces: selected() ? all
          .filter((eni) => !(settle === "missing" && eni.NetworkInterfaceId === second))
          .map((eni) => (settle === "available" && eni.NetworkInterfaceId === second)
            ? { ...eni, Status: "available", Attachment: undefined } : eni)
          .filter((eni) => matches(request.NetworkInterfaceIds, eni.NetworkInterfaceId) && array(request.Filters ?? []).every(({ Name, Values }) =>
            Name === "group-id" && eni.Groups.some(({ GroupId }) => matches(Values, GroupId)))) : [] };
      }
      default: {
        const { Alb, Listener, Route, TargetGroup, MountA, MountB } = infra.ids;
        if (!selected() || !matches(request.LoadBalancerArn, Alb) || !matches(request.ListenerArn, Listener) ||
            !matches(request.ListenerArns, Listener) || !matches(request.RuleArns, Route) || !matches(request.TargetGroupArn, TargetGroup) ||
            !matches(request.MountTargetId, MountA, MountB)) return fail("ResourceNotFoundException", "The infrastructure resource does not exist.");
        if (action === "DescribeTags") return { TagDescriptions: infra.responses.DescribeTags.TagDescriptions
          .filter(({ ResourceArn }) => matches(request.ResourceArns, ResourceArn)) };
        return infra.read(action, request);
      }
    }
  };

  const retireDefinitions = () => {
    for (const id of Object.values(currentDefs)) definitions.get(id)!.native.status = "INACTIVE";
  };
  const statementIds = (body: unknown): string[] => {
    if (typeof body !== "string") return [];
    return array(as(array(as(JSON.parse(body)).Statement))).flatMap((statement) => [statement.Resource].flat().map(String));
  };
  const checkPolicy = (body: unknown, resources: Record<string, unknown>, moment: string) => {
    if (typeof body !== "string") return;
    const known = new Set(Object.keys(resources));
    for (const id of statementIds(body)) {
      if (!id.startsWith("LogicalResourceId/") || known.has(id.slice("LogicalResourceId/".length))) continue;
      fail("ValidationError", `Error validating stack policy to be applied after ${moment}: `
        + `Unknown logical id '${id}' in statement {} - stack policies can only be applied to logical ids referenced in the template`);
    }
  };
  const protectedIds = (body: unknown): Set<string> => {
    const denied = new Set<string>();
    if (typeof body !== "string") return denied;
    for (const statement of array(as(array(as(JSON.parse(body)).Statement)))) {
      if (statement.Effect !== "Deny") continue;
      const actions = array(statement.Action).map(String);
      if (!actions.some((action) => ["Update:*", "Update:Replace"].includes(action))) continue;
      for (const id of [statement.Resource].flat().map(String)) {
        if (id.startsWith("LogicalResourceId/") && !id.endsWith("/*")) denied.add(id.slice("LogicalResourceId/".length));
      }
    }
    return denied;
  };
  const apply = (phase: string, input: AwsData): AwsData => {
    switch (phase) {
      case "create":
      case "candidate":
      case "quiesce":
      case "activate": {
        if (phase === "create") {
          if (selected() || control.reusedStack) return fail("AlreadyExistsException", `Stack ${names.stack} already exists`);
          const instance = String(array(input.Tags).find(({ Key }) => Key === "dev.eden.instance")?.Value);
          const nextNames = awsResourceNames({ ...identity, instance });
          if (withLogGroups().some(({ ids }) => ids.LogGroup === nextNames.logGroup)) {
            return fail("AlreadyExistsException", `Log group ${nextNames.logGroup} already exists`);
          }
          ordinal++;
          if (ordinal > 1) time = Math.max(time, +created + 1);
          created = new Date(time);
          identity.instance = instance;
          names = nextNames;
          ({ clusterArn, serviceArn } = ecsArns());
          const suffix = ordinal === 1 ? "abc123" : ordinal.toString(16).padStart(6, "0");
          secretArn = arn("secretsmanager", `secret:${names.secret}-${suffix}`);
          disableRollback = input.DisableRollback === true;
          policy = String(input.StackPolicyBody);
          sequence = 0;
          revision = 0;
          serviceLive = false;
          currentDefs = {};
          for (const id of Object.keys(memberStatus)) delete memberStatus[id];
          versions.length = 0;
          images.clear();
          layers.clear();
          parts.clear();
        } else if (!matchesStack(input.StackName)) return noStack(input.StackName);
        if (phase === "candidate" && disableRollback && Object.keys(currentDefs).length > 0) {
          // CloudFormation accepts the request and then refuses every replacement on a disable-rollback stack, as run 10's
          // events show: the resources fail, report a trivial rollback, and the stack ends UPDATE_FAILED.
          record(input, [stack("UPDATE_IN_PROGRESS"),
            ...definitionsOf(`Replacement type updates not supported on stack with disable-rollback.`),
            stack("UPDATE_IN_PROGRESS"),
            ...["ServiceDefinition", "ConnectivityDefinition", "MigrationDefinition"].map((id) =>
              [id, "AWS::ECS::TaskDefinition", "UPDATE_ROLLBACK_COMPLETE", "Rollback succeeded for the failed resources."] as [string, string, string, string]),
            stack("UPDATE_FAILED")]);
          status = "UPDATE_FAILED";
          return { StackId: infra.stack.id };
        }
        const before = { template, currentDefs: { ...currentDefs }, nonce, desired, serviceLive };
        for (const parameter of array(input.Parameters)) {
          if (parameter.ParameterKey === "OperationNonce" && parameter.UsePreviousValue !== true) nonce = String(parameter.ParameterValue);
          if (parameter.ParameterKey === "DesiredCount") desired = Number(parameter.ParameterValue);
        }
        if (typeof input.TemplateBody === "string") template = JSON.parse(input.TemplateBody) as AwsCfnTemplate;
        if (phase === "create" && (control.rollback === "create" || control.rollback === "create-stuck")) {
          template = JSON.parse(String(input.TemplateBody)) as AwsCfnTemplate;
          infra = infrastructure();
          // Like real AWS: the rollback deletes every member except the Retain ones, which it skips.
          for (const id of Object.keys(template.Resources)) {
            memberStatus[id] = id === "FileSystem" || id === "LogGroup" ? "DELETE_SKIPPED" : "DELETE_COMPLETE";
          }
          record(input, [stack("CREATE_IN_PROGRESS"), ["Service", "AWS::ECS::Service", "CREATE_FAILED", "Resource creation cancelled"],
            stack("CREATE_FAILED"), stack("ROLLBACK_IN_PROGRESS"), ...(control.rollback === "create-stuck" ? [] : [stack("ROLLBACK_COMPLETE")])]);
          status = control.rollback === "create-stuck" ? "ROLLBACK_IN_PROGRESS" : "ROLLBACK_COMPLETE";
          return { StackId: infra.stack.id };
        }
        if (phase === "create") checkPolicy(input.StackPolicyBody, template!.Resources, "creation");
        else for (const body of [input.StackPolicyBody, input.StackPolicyDuringUpdateBody]) checkPolicy(body, template!.Resources, "update");
        const effective = phase === "create" ? input.StackPolicyBody : input.StackPolicyBody ?? input.StackPolicyDuringUpdateBody ?? policy;
        const denied = protectedIds(effective);
        const replaced = (phase === "candidate" ? ["ServiceDefinition", "ConnectivityDefinition", "MigrationDefinition"] : [])
          .filter((id) => denied.has(id));
        if (replaced.length > 0) {
          fail("AccessDenied", `Stack ${names.stack} cannot be updated: protected resources [${replaced.join(", ")}] would be replaced `
            + `(Update:Replace denied by the stack policy)`);
        }
        if (phase === "candidate") {
          retireDefinitions();
          serviceLive = true;
          revision++;
          const familyNames = { ServiceDefinition: names.serviceFamily, ConnectivityDefinition: names.connectivityFamily, MigrationDefinition: names.migrationFamily };
          for (const [logical, family] of Object.entries(familyNames)) currentDefs[logical] = arn("ecs", `task-definition/${family}:${revision}`);
          for (const [logical, taskDefinitionArn] of Object.entries(currentDefs)) {
            const props = as(resolve(as(template!.Resources[logical]?.Properties), bindings(), true));
            const { tags, ...native } = props;
            definitions.set(taskDefinitionArn, {
              native: { ...native, taskDefinitionArn, revision, status: "ACTIVE", registeredAt: new Date(time) }, tags: array(tags),
            });
          }
        }
        if (phase === "activate") currentServiceTask = newTask(currentDefs.ServiceDefinition!, "service", "ecs-svc/1234", `service:${names.service}`);
        if (phase === "quiesce" && currentServiceTask !== undefined) {
          currentServiceTask.desiredStatus = "STOPPED";
          currentServiceTask.lastStatus = "STOPPING";
          settleAt = time + control.drainDelay;
          stopped();
        }
        if (phase !== "create" && typeof input.StackPolicyBody === "string") policy = input.StackPolicyBody;
        if (phase === "candidate" && ["candidate", "candidate-failed", "candidate-stuck"].includes(control.rollback!)) {
          const replacements = Object.values(currentDefs);
          template = before.template;
          currentDefs = before.currentDefs;
          nonce = before.nonce;
          desired = before.desired;
          serviceLive = before.serviceLive;
          for (const arn of replacements) definitions.delete(arn);
          for (const arn of Object.values(currentDefs)) definitions.get(arn)!.native.status = "ACTIVE";
          infra = infrastructure(currentServiceTask !== undefined);
          const rollback = (status: string, reason: string): [string, string, string, string][] =>
            ["ServiceDefinition", "ConnectivityDefinition", "MigrationDefinition"].map((id) => [id, "AWS::ECS::TaskDefinition", status, reason]);
          if (control.rollback === "candidate-stuck") {
            record(input, [stack("UPDATE_IN_PROGRESS"), ...definitionsOf("Resource creation cancelled"), stack("UPDATE_FAILED"),
              stack("UPDATE_ROLLBACK_IN_PROGRESS")]);
            status = "UPDATE_ROLLBACK_IN_PROGRESS";
          } else if (control.rollback === "candidate-failed") {
            record(input, [stack("UPDATE_IN_PROGRESS"), ...definitionsOf("Resource creation cancelled"), stack("UPDATE_FAILED"),
              stack("UPDATE_ROLLBACK_IN_PROGRESS"), ...rollback("UPDATE_ROLLBACK_FAILED", "Resource restoration failed"), stack("UPDATE_ROLLBACK_FAILED")]);
            status = "UPDATE_ROLLBACK_FAILED";
          } else {
            record(input, [stack("UPDATE_IN_PROGRESS"), ...definitionsOf("Resource creation cancelled"), stack("UPDATE_FAILED"),
              stack("UPDATE_ROLLBACK_IN_PROGRESS"), ...rollback("UPDATE_ROLLBACK_COMPLETE", "Rollback succeeded"), stack("UPDATE_ROLLBACK_COMPLETE")]);
            for (const id of Object.keys(currentDefs)) memberStatus[id] = "UPDATE_ROLLBACK_COMPLETE";
            status = "UPDATE_ROLLBACK_COMPLETE";
          }
          return { StackId: infra.stack.id };
        }
        if (phase === "activate" && control.rollback === "activate") {
          // Only the service's desired count changed; the rollback restores it and the service drains again.
          nonce = before.nonce;
          desired = before.desired;
          currentServiceTask.desiredStatus = "STOPPED";
          currentServiceTask.lastStatus = "STOPPING";
          settleAt = time + control.drainDelay;
          stopped();
          infra = infrastructure(currentServiceTask !== undefined);
          record(input, [stack("UPDATE_IN_PROGRESS"), ["Service", "AWS::ECS::Service", "UPDATE_FAILED", "Resource update cancelled"],
            stack("UPDATE_ROLLBACK_IN_PROGRESS"), ["Service", "AWS::ECS::Service", "UPDATE_ROLLBACK_COMPLETE", "Rollback succeeded"],
            stack("UPDATE_ROLLBACK_COMPLETE")]);
          status = "UPDATE_ROLLBACK_COMPLETE";
          return { StackId: infra.stack.id };
        }
        infra = infrastructure(currentServiceTask !== undefined);
        enter(phase === "create" ? "CREATE_COMPLETE" : "UPDATE_COMPLETE", input);
        return { StackId: infra.stack.id };
      }
      case "InitiateLayerUpload": return {
        uploadId: `00000000-0000-4000-8000-${String(++uploadId).padStart(12, "0")}`, partSize: 5 * 1024 * 1024,
      } satisfies InitiateLayerUploadResponse;
      case "UploadLayerPart": {
        const id = String(input.uploadId);
        parts.set(id, (parts.get(id) ?? 0) + (input.layerPartBlob as Buffer).byteLength);
        return { ...registry, uploadId: input.uploadId, lastByteReceived: input.partLastByte };
      }
      case "CompleteLayerUpload": {
        const [layerDigest] = input.layerDigests as string[];
        layers.set(layerDigest!, parts.get(String(input.uploadId))!);
        return { ...registry, uploadId: input.uploadId, layerDigest };
      }
      case "PutImage": {
        if (input.registryId !== registry.registryId || input.repositoryName !== registry.repositoryName) {
          return fail("RepositoryNotFoundException", "The requested fixture registry or repository does not match.");
        }
        const tag = String(input.imageTag);
        if (images.has(tag) && images.get(tag)?.imageDigest !== input.imageDigest) {
          return fail("ImageTagAlreadyExistsException", "The fixture cannot overwrite an immutable image tag.");
        }
        images.set(tag, { imageDigest: String(input.imageDigest), imageManifest: String(input.imageManifest) });
        return { image: { ...registry, imageId: { imageTag: input.imageTag, imageDigest: input.imageDigest } } };
      }
      case "PutSecretValue":
        requireSecret(input.SecretId);
        versions.push(String(input.ClientRequestToken));
        return { ARN: secretArn, VersionId: newest(versions) };
      case "connectivity":
      case "migration": {
        const job = newTask(String(input.taskDefinition),
          phase, String(input.startedBy), String(input.group), phase === "migration" ? control.failMigration : control.failConnectivity,
          input.tags === undefined ? [] : array(input.tags));
        return { tasks: [job], failures: [] };
      }
      case "BatchDeleteImage": {
        const account = String(input.registryId ?? config.account);
        if (!selected() || input.repositoryName !== registry.repositoryName || account !== registry.registryId) {
          return noRepository(input.repositoryName, account);
        }
        const imageTag = String(array(input.imageIds)[0]?.imageTag);
        const imageDigest = images.get(imageTag)?.imageDigest;
        images.delete(imageTag);
        return { imageIds: [{ imageTag, imageDigest }], failures: [] };
      }
      case "DeleteStack":
        if (!matchesStack(input.StackName)) return noStack(input.StackName);
        retireDefinitions();
        if (currentServiceTask !== undefined) {
          currentServiceTask.desiredStatus = "STOPPED";
          settleAt = time;
          stopped();
        }
        desired = 0;
        deleted.push({ ...infra, nonce, members: Object.entries(template!.Resources).map(([LogicalResourceId, item]) => ({
          LogicalResourceId, PhysicalResourceId: (physical() as AwsData)[LogicalResourceId], ResourceType: item.Type,
          ResourceStatus: memberStatus[LogicalResourceId] ?? (["FileSystem", "LogGroup"].includes(LogicalResourceId) ? "DELETE_SKIPPED" : "DELETE_COMPLETE"),
        })), retainedRemoved: "none" });
        enter("DELETE_COMPLETE", input);
        return {};
      default: throw new Error(`Unexpected write: ${phase}`);
    }
  };

  const api: AwsApi = {
    async assertScope() {
      if (control.wrongScope) throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "The test account does not match the selected account.");
    },
    async read(action, request) {
      reads.push({ action, request });
      try {
        return await (control.readback === undefined ? read(action, request) : control.readback(action, request, () => read(action, request)));
      } catch (error) {
        if (!(error instanceof AwsRequestFailure)) fixtureErrors.push(`${action}: ${String(error)}`);
        throw error;
      }
    },
    async write(action, request) {
      const phase = action === "CreateStack" ? "create" : action === "UpdateStack"
        ? request.TemplateBody === undefined ? array(request.Parameters).some((row) => row.ParameterValue === "1") ? "activate" : "quiesce" : "candidate"
        : action === "RunTask" && typeof request.taskDefinition === "string"
          ? request.taskDefinition === currentDefs.ConnectivityDefinition ? "connectivity"
            : request.taskDefinition === currentDefs.MigrationDefinition ? "migration" : action
          : action;
      const recorded = Object.fromEntries(Object.entries(request).filter(([key]) => key !== "SecretString" && key !== "layerPartBlob"));
      writes.push({ phase, action, request: recorded, time });
      await control.mutation?.(phase, action, request);
      if (control.drop.has(phase)) return fail("TimeoutError", "mock private AWS diagnostic");
      let reply: AwsData;
      try {
        reply = apply(phase, request);
      } catch (error) {
        if (!(error instanceof AwsRequestFailure)) fixtureErrors.push(`${action}: ${String(error)}`);
        throw error;
      }
      await control.afterWrite?.(phase, action, recorded, reply);
      return control.lose.has(phase) ? fail("TimeoutError", "mock private AWS diagnostic") : reply;
    },
  };
  return { api, clock, control, config, writes, reads, fixtureErrors,
    replaceServingTask() {
      if (currentServiceTask === undefined || desired !== 1) throw new Error("The fixture has no active service task to replace.");
      currentServiceTask.desiredStatus = "STOPPED";
      settleAt = time;
      stopped();
      currentServiceTask = newTask(currentDefs.ServiceDefinition!, "service", "ecs-svc/1234", `service:${names.service}`);
      infra = infrastructure(true);
      return currentServiceTask.taskArn;
    },
    // The operator removed the resources a rolled-back or destroyed create retained (the log group keeps the next
    // deploy's name); before that, a create under the same names is refused as occupied.
    forgetRetained(what: "log group" | "all" = "log group") {
      for (const item of deleted) item.retainedRemoved = what === "all" ? "all" : item.retainedRemoved === "all" ? "all" : "log group";
    },
    expireStoppedTasks() {
      for (const [arn, task] of tasks) if (task.lastStatus === "STOPPED") { tasks.delete(arn); taskEnis.delete(arn); }
    },
    get stackId() { return infra.stack.id; }, get names() { return names; }, get secretArn() { return secretArn; },
    get births() { return births().map(({ stack, ids }) => ({
      stackId: stack.id, instance: stack.tags["dev.eden.instance"]!, fileSystemId: ids.FileSystem, logGroupName: ids.LogGroup,
    })); },
    get desired() { return desired; }, get status() { return status; }, get alb() { return infra.albDns; },
    get nonce() { return nonce; }, get resources() { return physical(); } };
}

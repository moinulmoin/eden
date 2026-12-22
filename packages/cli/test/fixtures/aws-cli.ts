import { generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";

import { AwsRequestFailure, type AwsApi, type AwsClock, type AwsData, type AwsRead } from "../../src/eve-aws-api.js";
import { prepareAwsRuntime as prepareRuntime, verifyAwsRuntime } from "../../src/eve-aws-build.js";
import type { AwsConfig as AwsConfig2 } from "../../src/eve-aws-config.js";
import { runEveAwsCli, type AwsCliDependencies } from "../../src/eve-aws-cli.js";
import { awsProjectId, awsResourceNames, awsTags, type AwsCommandResult, type AwsHarnessOptions, type AwsSelector } from "../../src/eve-aws-contract.js";
import { awsArn } from "../../src/eve-aws-stack.js";
import type { AwsCfnTemplate } from "../../src/eve-aws-template.js";
import { awsInfrastructureFixture } from "./aws-infrastructure.js";
import { createHash } from "node:crypto";
import { createAwsProvider } from "../../src/eve-aws-provider.js";
import { buildEveCandidate, DEFAULT_EVE_NODE_IMAGE, EVE_COMPILED_MANIFEST_PATH } from "../../src/eve-candidate.js";
import type { DockerEngine } from "../../src/eve-docker-engine.js";
import type { EveProjectBuildCandidate } from "../../src/eve-packaging.js";
export const transactionConfig: AwsConfig2 = {
  account: "123456789012", region: "us-east-1", vpc: "vpc-01234567", subnets: ["subnet-01234567", "subnet-89abcdef"],
  hostname: "example.eden.test", dbSecurityGroup: "sg-ffffeeee",
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/11111111-1111-4111-8111-111111111111",
};

vi.mock("../../src/eve-aws-build.js", async (original) => ({
  ...(await original<typeof import("../../src/eve-aws-build.js")>()),
  prepareAwsRuntime: vi.fn(),
  verifyAwsRuntime: vi.fn(),
}));

vi.mock("../../src/eve-candidate.js", async (original) => ({
  ...(await original<typeof import("../../src/eve-candidate.js")>()),
  buildEveCandidate: vi.fn(),
}));

export const prepareAwsRuntime = prepareRuntime;
export const buildEveCandidateMock = buildEveCandidate;

export function der(tag: number, ...fields: Uint8Array[]): Buffer {
  const body = Buffer.concat(fields);
  const { length } = body;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}

export function selfSigned(hostname: string, serial: number) {
  const sequence = (...fields: Uint8Array[]) => der(0x30, ...fields);
  const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const algorithm = sequence(oid("2a8648ce3d040302"));
  const name = sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from(hostname)))));
  const validity = sequence(der(0x17, Buffer.from("240101000000Z")), der(0x18, Buffer.from("20991231235959Z")));
  const subjectAltName = sequence(oid("551d11"), der(0x04, sequence(der(0x82, Buffer.from(hostname)))));
  const ca = der(0x01, Buffer.of(0xff));
  const basicConstraints = sequence(oid("551d13"), ca, der(0x04, sequence(ca)));
  const certificate = sequence(
    der(0xa0, der(0x02, Buffer.of(2))), der(0x02, Buffer.of(serial)), algorithm, name, validity,
    name, publicKey.export({ type: "spki", format: "der" }), der(0xa3, sequence(basicConstraints, subjectAltName)),
  );
  const signature = der(0x03, Buffer.of(0), sign("sha256", certificate, privateKey));
  const base64 = sequence(certificate, algorithm, signature).toString("base64").replace(/.{64}(?=.)/gu, "$&\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
  };
}

const config = {
  account: "123456789012", region: "us-east-1",
  vpc: "vpc-11223344", subnets: ["subnet-11223344", "subnet-55667788"],
  hostname: "eve.example.test",
  certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
export const imageId = `sha256:${"c".repeat(64)}`;
export const canary = "runtime-value-that-must-not-be-printed";
export const password = "private-db-password";
export const dbUrl = `postgres://user:${password}@db.example.test:5432/eden?sslmode=verify-full&sslrootcert=%2Fworkspace%2Frds-roots.crt`;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

export async function fixture(contents = `WORKFLOW_POSTGRES_URL=${dbUrl}\nMODEL_KEY=${canary}\n`) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-aws-cli-")));
  roots.push(root);
  const configPath = join(root, "aws.json");
  const envFile = join(root, "runtime.input");
  await mkdir(join(root, "agent"));
  await Promise.all([
    writeFile(configPath, JSON.stringify(config)),
    writeFile(envFile, contents),
    writeFile(join(root, "agent/sandbox.ts"), "export default { };\n"),
    writeFile(join(root, ".env"), "malformed ambient env file\n"),
  ]);
  const settings = {
    target: "--target=aws", project: `--project=${root}`, environment: "--env=preview", name: "--name=fixture",
    config: `--aws-config=${relative(process.cwd(), configPath)}`, envFile: `--env-file=${relative(process.cwd(), envFile)}`,
  };
  return { root, settings };
}

export async function invoke(argv: readonly string[], provider: NonNullable<AwsCliDependencies["provider"]>, options?: AwsHarnessOptions) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runEveAwsCli(argv, options, { provider, stdout: (chunk) => stdout.push(chunk), stderr: (chunk) => stderr.push(chunk) });
  return { code, stdout, stderr };
}

export async function jsonOutcome(argv: readonly string[], provider: NonNullable<AwsCliDependencies["provider"]>, options?: AwsHarnessOptions) {
  const { code, stdout, stderr } = await invoke([...argv, "--json"], provider, options);
  expect(stdout).toHaveLength(1);
  expect(stderr).toEqual([]);
  const [serialized = ""] = stdout;
  expect(serialized.trim().split("\n")).toHaveLength(1);
  expect(serialized).not.toContain(canary);
  expect(serialized).not.toContain(password);
  const result = JSON.parse(serialized) as AwsCommandResult;
  return { code, result, serialized };
}

export type Provider = ReturnType<NonNullable<AwsCliDependencies["provider"]>>;
export const unexpected = async (): Promise<never> => { throw new Error("A real or unexpected engine operation was attempted"); };
const engine: DockerEngine = {
  socket: "unix:///fixture.sock", id: "fixture-engine",
  assertPinned: unexpected, read: unexpected, mutate: unexpected, inspect: unexpected,
};
export const evidence = {
  ok: true, imageDigest: imageId, imageReference: imageId,
  checks: [{ id: "VAL-BUILD-005", status: "passed", message: "Proved local disposable boot." }],
  cleanup: { bootContainerId: null, bootContainerRemoved: true, imageIdentity: "exact", imageRetained: false, verified: true },
} as const;

export function fakeProvider(overrides: Partial<Provider> = {}) {
  return vi.fn((): Provider => ({
    async checkAccess() {
      return { scope: { engine, api: { assertScope: unexpected, read: unexpected, write: unexpected } }, checks: [], warnings: [] };
    },
    async inspectTarget() {
      return { checks: [], warnings: [], readExact: async () => ({ checks: [], target: {} as never }) };
    },
    apply: unexpected,
    destroy: unexpected,
    ...overrides,
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(verifyAwsRuntime).mockResolvedValue(evidence);
  vi.mocked(buildEveCandidate).mockImplementation(async (_request, options, generationsRoot) => {
    const generationId = options.generationId ?? "missing-generation-id";
    const generationRoot = join(generationsRoot, generationId);
    const snapshotRoot = join(generationRoot, "snapshot");
    const files = [
      [EVE_COMPILED_MANIFEST_PATH, { schedules: [], config: { experimental: { workflow: { world: "@workflow/world-postgres" } } } }],
      ["node_modules/eve/package.json", { version: "1.6.1", dependencies: { "@workflow/core": "4.0.0-beta.62" } }],
      ["node_modules/@workflow/world-postgres/package.json", { version: "5.5.1", dependencies: { "@workflow/world": "4.0.0-beta.62" } }],
    ] as const;
    for (const [path, data] of files) {
      const absolute = join(snapshotRoot, path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, JSON.stringify(data));
    }
    const candidate = {
      generationId, generationRoot, snapshotRoot,
      sourceDigest: "a".repeat(64), generatedOutput: { outputDigest: "b".repeat(64) },
    } as EveProjectBuildCandidate;
    return {
      packaging: { candidate, deployable: true, returnCode: "EVE_PACKAGE_READY" },
      nodeImage: DEFAULT_EVE_NODE_IMAGE,
      discardPackagingImage: async () => {},
    } as Awaited<ReturnType<typeof buildEveCandidate>>;
  });
});

const born = new Date("2026-12-03T12:00:00.000Z");
const mediaType = "application/vnd.docker.distribution.manifest.v2+json";
const digest = (bytes: string | Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const fail = (name: string, message: string): never => {
  // Transport failures carry no service metadata; the SDK's service errors carry what the refusal logic reads.
  if (name === "TimeoutError" || name === "NetworkingError") throw new AwsRequestFailure({ name, message });
  const status = name.startsWith("AccessDenied") ? 403 : 400;
  throw new AwsRequestFailure({ name, message, $fault: "client", $metadata: { httpStatusCode: status, requestId: "fixture-request" },
    $response: { statusCode: status } });
};
const as = (value: unknown) => value as AwsData;
const array = (value: unknown) => value as AwsData[];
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
    nonce: string; members: AwsData[]; retainedRemoved: "none" | "log group" | "all"; createdAt: Date; logCreatedAt?: Date;
    logCreated: boolean;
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
  // Whether the current attempt created its log group at all: a create rolling back on the occupied name never did,
  // and a birth without one lists nothing for the name once deleted.
  let logCreated = true;
  let settleAt = 0;
  let template: AwsCfnTemplate | undefined;
  let policy: string | undefined;
  let taskId = 0;
  let currentServiceTask: AwsData | undefined;
  const images = new Map<string, { imageDigest: string; imageManifest: string }>();
  const versions: string[] = [];
  const events: AwsData[] = [];
  const tasks = new Map<string, AwsData>();
  const definitions = new Map<string, { native: AwsData; tags: AwsData[] }>();
  const taskEnis = new Map<string, { id: string; ip: string; stoppedAt: number | undefined }>();
  let currentDefs: Record<string, string> = {};
  // The exact tags the create carried: CloudFormation echoes them, never the fixture's own synthesis.
  let createTags: AwsData[] | undefined;
  const writes: { phase: string; action: string; request: AwsData; time: number }[] = [];
  const reads: { action: string; request: AwsData }[] = [];
  const fixtureErrors: string[] = [];
  const control = {
    lose: new Set<string>(), drop: new Set<string>(), wrongScope: false, reusedStack: false, foreignStack: false, failMigration: 0, failPush: false,
    drainDelay: 0,
    mutation: undefined as BeforeWrite | undefined, afterWrite: undefined as AfterWrite | undefined,
    // Runs after the daemon's push landed the immutable tag, before the publication observes it: where an interruption
    // of the landed push's observation is staged.
    afterPush: undefined as (() => void) | undefined,
    readback: undefined as ((action: string, request: AwsData, original: () => Promise<AwsData>) => Promise<AwsData>) | undefined,
    // Like real AWS with rollback enabled: a candidate update whose replacements fail rolls back ("candidate"), ends
    // UPDATE_ROLLBACK_FAILED ("candidate-failed") or stays rolling back ("candidate-stuck"); an activation whose service
    // update fails rolls back ("activate"); a first create whose service fails rolls back ("create"). The stack policy an
    // update set stays, as CloudFormation keeps it.
    rollback: undefined as "candidate" | "candidate-failed" | "candidate-stuck" | "create" | "create-stuck" | "activate" | undefined,
  };

  const selected = () => status !== "MISSING" && status !== "DELETE_COMPLETE";
  const births = () => selected() ? [...deleted, infra] : deleted;
  const withLogGroups = () => births().filter((item) => (!("retainedRemoved" in item) ? logCreated : item.logCreated) &&
    (!("retainedRemoved" in item) || item.retainedRemoved === "none"));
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
    ["ServiceDefinition", "MigrationDefinition"].map((id) => [id, "AWS::ECS::TaskDefinition", "UPDATE_FAILED", reason]);
  const versionMap = () => Object.fromEntries(versions.map((id, index) => [
    id, index === versions.length - 1 ? ["AWSCURRENT"] : index === versions.length - 2 ? ["AWSPREVIOUS"] : [],
  ]));
  const inCluster = (id: unknown, cluster: string) => id === cluster || id === cluster.split("/").at(-1);
  const listTasks = (request: AwsData) => [...tasks.values()].filter((row) => inCluster(request.cluster, String(row.clusterArn)) &&
    row.desiredStatus === (request.desiredStatus ?? "RUNNING") && matches(request.startedBy, String(row.startedBy)));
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
            }] };
          }
          return noStack(id);
        }
        const outputs = Object.entries(template?.Outputs ?? {}).map(([OutputKey, output]) => ({
          OutputKey, OutputValue: String(resolve(output.Value, bindings())),
        }));
        // A foreign stack carries the same name and stack role but another instance: the identity tags are the only
        // thing that tells it apart, exactly as a stack created outside this target would read.
        const stackTags = (createTags ?? tagList("stack").map(({ key, value }) => ({ Key: key, Value: value })))
          .map(({ Key, Value }) => ({ Key,
            Value: control.foreignStack && Key === "dev.eden.instance" ? "99999999-9999-4999-8999-999999999999" : Value }));
        return { Stacks: [{
          StackName: names.stack, StackId: reused ? reusedId : infra.stack.id,
          StackStatus: selected() ? status : "CREATE_COMPLETE", Tags: stackTags,
          Parameters: [{ ParameterKey: "OperationNonce", ParameterValue: nonce }, { ParameterKey: "DesiredCount", ParameterValue: String(desired) }],
          Outputs: outputs,
        }] };
      }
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
      case "ListImages": return { imageIds: [...images].map(([imageTag, image]) => ({ imageTag, imageDigest: image.imageDigest })) };
      case "DescribeImages": {
        const [id] = array(request.imageIds);
        const entry = id?.imageTag === undefined ? [...images].find(([, row]) => row.imageDigest === id?.imageDigest)
          : [...images].find(([tag]) => tag === id.imageTag);
        // As AWS documents them: DescribeImages throws ImageNotFoundException for a missing selection and answers
        // successes without a failures array; BatchGetImage keeps its failures entries.
        // https://docs.aws.amazon.com/AmazonECR/latest/APIReference/API_DescribeImages.html
        if (entry === undefined) {
          return fail("ImageNotFoundException",
            `The image with imageId '{imageTag:${id?.imageTag ?? "null"}, imageDigest:${id?.imageDigest ?? "null"}}' does not exist within repository '${names.repository}' in the registry with id '${config.account}'`);
        }
        return { imageDetails: [{ ...registry, imageDigest: entry[1].imageDigest, imageTags: [entry[0]],
          imagePushedAt: new Date(time), imageSizeInBytes: 1, imageManifestMediaType: mediaType }] };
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
      case "GetAuthorizationToken": return { authorizationData: [{
        authorizationToken: "fixture-auth-token", expiresAt: new Date(time + 43_200_000),
        proxyEndpoint: `https://${config.account}.dkr.ecr.${config.region}.amazonaws.com`,
      }] };
      case "ListSecretVersionIds":
        requireSecret(request.SecretId);
        // Real AWS omits VersionStages entirely on a fully-deprecated version — captured live from the secrets
        // service: a version with no labels answers VersionId only, never an empty array.
        return { ARN: secretArn, Name: names.secret,
          Versions: Object.entries(versionMap()).map(([VersionId, VersionStages]) =>
            VersionStages.length === 0 ? { VersionId } : { VersionId, VersionStages }) };
      case "ListServices": return { serviceArns: selected() && serviceLive && inCluster(request.cluster, clusterArn) ? [serviceArn] : [] };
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
          ...workload, serviceArn, clusterArn: cluster, status: "ACTIVE", createdAt: created,
          desiredCount: desired, runningCount: desired, pendingCount: 0, tags: tagList("service"),
          deploymentConfiguration: { ...deploymentConfiguration, deploymentCircuitBreaker },
          resourceManagementType: "CUSTOMER" satisfies Service["resourceManagementType"],
          currentServiceDeployment: deploymentArn(), currentServiceRevisions: [{ arn: revisionArn(), requestedTaskCount: desired, runningTaskCount: desired, pendingTaskCount: 0 }],
          deployments: [{ id: "ecs-svc/1234", status: "PRIMARY", rolloutState: "COMPLETED", taskDefinition: currentDefs.ServiceDefinition,
            runningCount: desired, pendingCount: 0, desiredCount: desired }],
        };
      });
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
      case "DescribeLogGroups": {
        const prefix = String(request.logGroupNamePrefix ?? "");
        return { logGroups: withLogGroups().filter((item) => item.ids.LogGroup.startsWith(prefix))
          .map((item) => ({ logGroupName: item.ids.LogGroup,
            creationTime: +((item as { logCreatedAt?: Date }).logCreatedAt ?? (item as { createdAt?: Date }).createdAt ?? created) })) };
      }
      case "DescribeFileSystems": {
        const rows = withFileSystems().map((item) => ({
          FileSystemId: item.ids.FileSystem, OwnerId: config.account,
          CreationTime: item === infra ? created : (item as { createdAt?: Date }).createdAt ?? created,
          FileSystemArn: arn("elasticfilesystem", `file-system/${item.ids.FileSystem}`), LifeCycleState: "available",
        }));
        if (request.FileSystemId === undefined) return { FileSystems: rows };
        const id = String(request.FileSystemId);
        const found = rows.filter((row) => row.FileSystemId === id);
        if (found.length === 0) return fail("FileSystemNotFound", `File system ${id} does not exist`);
        return { FileSystems: found };
      }
      case "DescribeSecurityGroups": {
        if (String(request.GroupIds) === config.dbSecurityGroup) return { SecurityGroups: [{
          GroupId: config.dbSecurityGroup, OwnerId: config.account, VpcId: config.vpc, IpPermissions: [],
        }] };
        return { SecurityGroups: [] };
      }
      case "DescribeTargetHealth": {
        const reply = await infra.read(action, request);
        const servingEni = currentServiceTask === undefined ? undefined : taskEnis.get(currentServiceTask.taskArn as string);
        return servingEni === undefined ? reply : { ...reply, TargetHealthDescriptions: array(reply.TargetHealthDescriptions).map((row) =>
          ({ ...as(row), Target: { ...as(as(row).Target), Id: servingEni.ip } })) };
      }
      default: return fail("ResourceNotFoundException", `The fixture has no read for ${action}.`);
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
          createTags = array(input.Tags).map(({ Key, Value }) => ({ Key: String(Key), Value: String(Value) }));
          sequence = 0;
          revision = 0;
          serviceLive = false;
          currentDefs = {};
          for (const id of Object.keys(memberStatus)) delete memberStatus[id];
          versions.length = 0;
          images.clear();
        } else if (!matchesStack(input.StackName)) return noStack(input.StackName);
        if (phase === "candidate" && disableRollback && Object.keys(currentDefs).length > 0) {
          // CloudFormation accepts the request and then refuses every replacement on a disable-rollback stack, as run 10's
          // events show: the resources fail, report a trivial rollback, and the stack ends UPDATE_FAILED.
          record(input, [stack("UPDATE_IN_PROGRESS"),
            ...definitionsOf(`Replacement type updates not supported on stack with disable-rollback.`),
            stack("UPDATE_IN_PROGRESS"),
            ...["ServiceDefinition", "MigrationDefinition"].map((id) =>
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
        // A log group name an earlier retained attempt still holds surfaces as CloudFormation's own create rollback:
        // the member fails to create and the stack rolls back, which is the signal Eden reports.
        const occupied = phase === "create" && withLogGroups().some(({ ids }) => ids.LogGroup === names.logGroup);
        if (phase === "create") logCreated = !occupied;
        const createRollback = occupied || control.rollback === "create" || control.rollback === "create-stuck";
        if (phase === "create" && createRollback) {
          template = JSON.parse(String(input.TemplateBody)) as AwsCfnTemplate;
          infra = infrastructure();
          // Like real AWS: the rollback deletes every member except the Retain ones, which it skips. The colliding log
          // group was never created: it failed, so the rollback does not retain it under this attempt.
          for (const id of Object.keys(template.Resources)) {
            memberStatus[id] = occupied && id === "LogGroup" ? "CREATE_FAILED"
              : id === "FileSystem" || id === "LogGroup" ? "DELETE_SKIPPED" : "DELETE_COMPLETE";
          }
          const failed: [string, string, string, string] = occupied
            ? ["LogGroup", "AWS::Logs::LogGroup", "CREATE_FAILED", `Resource already exists: ${names.logGroup}`]
            : ["Service", "AWS::ECS::Service", "CREATE_FAILED", "Resource creation cancelled"];
          record(input, [stack("CREATE_IN_PROGRESS"), failed,
            stack("CREATE_FAILED"), stack("ROLLBACK_IN_PROGRESS"),
            ...(occupied || control.rollback !== "create-stuck" ? [stack("ROLLBACK_COMPLETE")] : [])]);
          status = !occupied && control.rollback === "create-stuck" ? "ROLLBACK_IN_PROGRESS" : "ROLLBACK_COMPLETE";
          return { StackId: infra.stack.id };
        }
        if (phase === "create") checkPolicy(input.StackPolicyBody, template!.Resources, "creation");
        else for (const body of [input.StackPolicyBody, input.StackPolicyDuringUpdateBody]) checkPolicy(body, template!.Resources, "update");
        const effective = phase === "create" ? input.StackPolicyBody : input.StackPolicyBody ?? input.StackPolicyDuringUpdateBody ?? policy;
        const denied = protectedIds(effective);
        const replaced = (phase === "candidate" ? ["ServiceDefinition", "MigrationDefinition"] : [])
          .filter((id) => denied.has(id));
        if (replaced.length > 0) {
          fail("AccessDenied", `Stack ${names.stack} cannot be updated: protected resources [${replaced.join(", ")}] would be replaced `
            + `(Update:Replace denied by the stack policy)`);
        }
        if (phase === "candidate") {
          retireDefinitions();
          serviceLive = true;
          revision++;
          const familyNames = { ServiceDefinition: names.serviceFamily, MigrationDefinition: names.migrationFamily };
          for (const [logical, family] of Object.entries(familyNames)) currentDefs[logical] = arn("ecs", `task-definition/${family}:${revision}`);
          for (const [logical, taskDefinitionArn] of Object.entries(currentDefs)) {
            const props = as(resolve(as(template!.Resources[logical]?.Properties), bindings(), true));
            const { tags, ...native } = props;
            definitions.set(taskDefinitionArn, {
              native: { ...native, taskDefinitionArn, revision, status: "ACTIVE", registeredAt: new Date(time) }, tags: array(tags),
            });
          }
        }
        if ((phase === "candidate" || phase === "quiesce") && desired === 0 && currentServiceTask !== undefined) {
          currentServiceTask.desiredStatus = "STOPPED";
          currentServiceTask.lastStatus = "STOPPING";
          settleAt = time + control.drainDelay;
          stopped();
        }
        if (phase === "activate" && desired === 1 && currentServiceTask === undefined) {
          currentServiceTask = newTask(currentDefs.ServiceDefinition!, "service", "ecs-svc/1234", `service:${names.service}`);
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
            ["ServiceDefinition", "MigrationDefinition"].map((id) => [id, "AWS::ECS::TaskDefinition", status, reason]);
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
      case "PutSecretValue":
        requireSecret(input.SecretId);
        versions.push(String(input.ClientRequestToken));
        return { ARN: secretArn, VersionId: newest(versions) };
      case "migration": {
        const job = newTask(String(input.taskDefinition),
          phase, String(input.startedBy), String(input.group), control.failMigration,
          input.tags === undefined ? [] : array(input.tags));
        return { tasks: [job], failures: [] };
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
        deleted.push({ ...infra, nonce, createdAt: created, members: Object.entries(template!.Resources).map(([LogicalResourceId, item]) => ({
          LogicalResourceId, PhysicalResourceId: (physical() as AwsData)[LogicalResourceId], ResourceType: item.Type,
          ResourceStatus: memberStatus[LogicalResourceId] ?? (["FileSystem", "LogGroup"].includes(LogicalResourceId) ? "DELETE_SKIPPED" : "DELETE_COMPLETE"),
        })), retainedRemoved: "none", logCreated });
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
          ? request.taskDefinition === currentDefs.MigrationDefinition ? "migration" : action
          : action;
      const recorded = Object.fromEntries(Object.entries(request).filter(([key]) => key !== "SecretString"));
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
    // The Docker daemon's push of the pinned local image: the immutable tag lands on the manifest digest the fixture
    // computes for it, as ECR would store it; a configured failure means the daemon reported failure before landing it.
    pushImage(tag: string, configDigest: string) {
      if (control.failPush) throw new Error("The fixture Docker daemon could not complete the push.");
      if (images.has(tag)) throw new Error(`The fixture cannot overwrite the immutable image tag ${tag}.`);
      // What the daemon's push stores: a schema-2 manifest whose config descriptor is the pinned local image's digest;
      // the sha256 of its bytes is the manifest digest ECR pins for the tag.
      const imageManifest = JSON.stringify({
        schemaVersion: 2, mediaType,
        config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: configDigest, size: 2 },
        layers: [{ mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", digest: digest(`${repositoryUri}:${tag}:layer`), size: 3 }],
      });
      images.set(tag, { imageDigest: digest(imageManifest), imageManifest });
      control.afterPush?.();
    },
    replaceServingTask() {
      if (currentServiceTask === undefined || desired !== 1) throw new Error("The fixture has no active service task to replace.");
      currentServiceTask.desiredStatus = "STOPPED";
      settleAt = time;
      stopped();
      currentServiceTask = newTask(currentDefs.ServiceDefinition!, "service", "ecs-svc/1234", `service:${names.service}`);
      infra = infrastructure(true);
      return currentServiceTask.taskArn;
    },
    // A newer deploy's candidate landed behind this command's back: its own phase nonce and fresh task definition
    // revisions are what reads answer now, exactly as a concurrent writer's committed update would read.
    supersedeExternally() {
      nonce = "33333333-3333-4333-8333-333333333333";
      revision++;
      for (const [logical, family] of Object.entries({ ServiceDefinition: names.serviceFamily, MigrationDefinition: names.migrationFamily })) {
        const arnValue = arn("ecs", `task-definition/${family}:${revision}`);
        const previous = currentDefs[logical];
        if (previous !== undefined) {
          const kept = definitions.get(previous);
          if (kept !== undefined) definitions.set(arnValue, { native: { ...kept.native, taskDefinitionArn: arnValue, revision, status: "ACTIVE" }, tags: kept.tags });
        }
        currentDefs[logical] = arnValue;
      }
    },
    // The console or another session quiescing the stack behind Eden's back: the count parameter drops to 0 and the
    // running task stops, exactly as a landed quiesce update would leave it.
    quiesceExternally() {
      if (currentServiceTask === undefined) throw new Error("The fixture has no service task to quiesce.");
      desired = 0;
      currentServiceTask.desiredStatus = "STOPPED";
      settleAt = time;
      stopped();
    },
    // The operator removed the resources a rolled-back or destroyed create retained (the log group keeps the next
    // deploy's name); before that, a create under the same names is refused as occupied.
    forgetRetained(what: "log group" | "all" = "log group") {
      for (const item of deleted) item.retainedRemoved = what === "all" ? "all" : item.retainedRemoved === "all" ? "all" : "log group";
    },
    // Like real AWS: the operator deleted the retained log group and a different group with the same name exists now,
    // created later — what a recreated group or a foreign occupant reads as.
    recreateLogGroup() {
      for (const item of deleted) {
        if (item.retainedRemoved !== "none") continue;
        item.logCreatedAt = new Date(+item.createdAt + 60_000);
      }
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

const shippedEntry = async () => (await import("../../dist/eve-aws-entry.js")).EVE_AWS_ENTRY_SOURCE;

export async function transaction(selected = transactionConfig, entry: "stub" | "shipped" = "stub", contents?: string) {
  const { root, settings } = await fixture(contents);
  await writeFile(join(root, "aws.json"), JSON.stringify(selected));
  const aws = awsTransactionFixture({ projectRoot: root, environment: "preview", name: "fixture" }, selected);
  const state = join(root, ".eden/eve-deploy/providers/aws/targets/preview-fixture");
  const targetFile = join(state, "target.json");
  const dispose = vi.fn(async () => {});
  const healthy = vi.fn(async () => true);
  const cname = vi.fn(async (): Promise<string[]> => []);
  const provider: NonNullable<AwsCliDependencies["provider"]> = (config, options) =>
    createAwsProvider(config, options, { api: aws.api, clock: aws.clock, engine: async () => engine,
      entry: entry === "shipped" ? shippedEntry : async () => "process.exit(0)", serving: { healthy, cname } });
  vi.mocked(prepareAwsRuntime).mockImplementation(async () => ({
    ...evidence, imageId, imageDigest: imageId, imageReference: imageId,
    cleanup: { ...evidence.cleanup, imageRetained: true },
    pushImage: async (reference) => aws.pushImage(reference.split(":").at(-1)!, imageId),
    revalidate: async () => {}, dispose,
  }));
  const invoke = (command: "preflight" | "deploy" | "destroy", options?: AwsHarnessOptions) => jsonOutcome(
    [command, ...Object.entries(settings).filter(([key]) => command !== "destroy" || key !== "envFile").map(([, flag]) => flag)], provider, options,
  );
  // The target state exactly as the file holds it, or null when there is none.
  const targetState = async () => JSON.parse(await readFile(targetFile, "utf8").catch(() => "null")) as Record<string, unknown> | null;
  return { aws, root, state, targetFile, targetState, dispose, healthy, cname, invoke, provider, settings };
}

export type Transaction = Awaited<ReturnType<typeof transaction>>;

export const phases = (txn: Transaction) => txn.aws.writes.map(({ phase }) => phase);

// Every reply lost at the transport: the writes land, their answers never arrive, and the command's reads decide.
// The mutation hook asserts the secret values never leave the put they belong to.
export async function transactionWithLostReplies() {
  const txn = await transaction();
  const { aws } = txn;
  for (const action of ["create", "candidate", "activate", "quiesce", "PutSecretValue",
    "migration", "DeleteStack"]) aws.control.lose.add(action);
  aws.control.drainDelay = 1_000;
  aws.control.mutation = async (_phase, _action, input) => {
    const { SecretString, ...fields } = input;
    if (SecretString !== undefined) {
      expect(JSON.parse(String(SecretString))).toEqual({ MODEL_KEY: canary, WORKFLOW_POSTGRES_URL: dbUrl });
      expect(input.SecretId).toBe(aws.secretArn);
    }
    expect(JSON.stringify(fields)).not.toContain(canary);
    expect(JSON.stringify(fields)).not.toContain(password);
  };
  return txn;
}

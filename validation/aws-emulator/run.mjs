// Runs the internal AWS provider's transaction steps against AWS Emulator and prints what the
// emulator accepted, faked or refused. See docs/validation.md, "AWS Emulator check".
//
//   node --import ./guard.mjs --import ./endpoint.mjs run.mjs
//
// Every request the provider sends goes through `call` below, so each one is logged with the SDK's
// answer. The run fails when the emulator refuses a request for a reason other than an expected
// absence, when a request tries to leave loopback, or when a harness step does not reach its state.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { violations } from "./guard.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const cliRoot = join(repoRoot, "packages/cli");
const dist = (file) => import(pathToFileURL(join(cliRoot, "dist", file)).href);
const cliRequire = createRequire(join(cliRoot, "package.json"));
const rootRequire = createRequire(join(repoRoot, "package.json"));
// Raw SDK clients create the prerequisites a user owns on AWS (VPC, subnets, route, DNS zone,
// certificate). They load through the CLI package, or the root for a client only the check needs.
const sdk = async (name) => {
  for (const load of [cliRequire, rootRequire]) {
    try {
      return load(`@aws-sdk/${name}`);
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
    }
  }
  throw new Error(`@aws-sdk/${name} is not installed`);
};

const endpoint = process.env.EDEN_AWS_EMULATOR_ENDPOINT;
const credentials = { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY };
const settings = {
  EDEN_AWS_EMULATOR_ENDPOINT: endpoint, EDEN_AWS_EMULATOR_WORK: process.env.EDEN_AWS_EMULATOR_WORK,
  EDEN_AWS_EMULATOR_IMAGE: process.env.EDEN_AWS_EMULATOR_IMAGE,
  EDEN_AWS_EMULATOR_VERSION: process.env.EDEN_AWS_EMULATOR_VERSION, EDEN_AWS_EMULATOR_ENGINE: process.env.EDEN_AWS_EMULATOR_ENGINE,
};
const missing = Object.entries(settings).filter(([, value]) => value === undefined).map(([key]) => key);
if (missing.length > 0) throw new Error(`run through validation/aws-emulator/run.sh; missing ${missing.join(", ")}`);
if (!/^https:\/\/127\.0\.0\.1:\d{1,5}$/u.test(endpoint)) throw new Error("EDEN_AWS_EMULATOR_ENDPOINT must be loopback HTTPS");
if (!credentials.accessKeyId?.startsWith("EMULATOR") || !credentials.secretAccessKey) {
  throw new Error("The shell does not carry the emulator's credentials");
}
const work = realpathSync(process.env.EDEN_AWS_EMULATOR_WORK);
const region = "us-west-2";
const account = "000000000000";
const hostname = "eden.emulator.test";
const zone = "emulator.test";
const startedAt = Date.now();

// Eden waits on the provider's clock for stack and job windows. Six times the wall clock bounds the
// run to a few minutes while leaving every window in place.
const clockFactor = 6;
const wall = Date.now();
const origin = performance.now();
const clock = {
  now: () => wall + Math.floor((performance.now() - origin) * clockFactor),
  sleep: (ms) => new Promise((done) => setTimeout(done, Math.ceil(ms / clockFactor))),
  jitter: Math.random,
};

// Error codes AWS returns for a resource that does not exist. Any other refusal of an Eden request
// fails the run.
const absence = new Set([
  "ValidationError", "RepositoryNotFoundException", "RepositoryPolicyNotFoundException", "LifecyclePolicyNotFoundException",
  "NoSuchEntityException", "ResourceNotFoundException", "ResourceNotFoundFault", "FileSystemNotFound", "ClusterNotFoundException",
  "ClientException", "ServiceLoadBalancerNotFound", "ListenerNotFound", "TargetGroupNotFound", "RuleNotFound",
]);
const log = [];
// Request fields too large or too private for the per-call log.
const hidden = new Set(["layerPartBlob", "TemplateBody", "SecretString", "SecretBinary"]);
const translated = [];
const refused = [];
const mounts = new Map();
const mountGroups = new Map();
const taskStates = new Set();
let phase = "setup";
let names = {};
const describe = (error) => {
  const data = error !== null && typeof error === "object" ? error : {};
  return {
    name: typeof data.name === "string" ? data.name : String(error), code: data.code, message: data.message,
    httpStatus: data.$metadata?.httpStatusCode ?? null, requestId: data.$metadata?.requestId ?? null,
    stack: typeof data.stack === "string" ? data.stack.split("\n").slice(1, 5).join("\n") : undefined,
  };
};

// The emulator answers with loopback substitutes where AWS answers with a public hostname, and mints
// a generic physical ID for AWS::IAM::RolePolicy where CloudFormation uses <PolicyName>|<RoleName>.
// Eden pins the AWS forms. The remaining explicit fidelity adaptations live in call below.
function translate(value, path = "") {
  if (typeof value === "string") {
    let next = value
      .replace(/(\d{12}\.dkr\.ecr\.[a-z0-9-]+)\.localhost\//gu, "$1.amazonaws.com/")
      .replace(/(https:\/\/\d{12}\.dkr\.ecr\.[a-z0-9-]+)\.localhost\/?$/u, "$1.amazonaws.com");
    if ((/^LoadBalancers\.\d+\.DNSName$/u.test(path) || /\.Outputs\.\d+\.OutputValue$/u.test(path)) && /^127\.0\.0\.1:\d+$/u.test(value)) {
      next = `${names.stack}-${value.split(":")[1]}.${region}.elb.amazonaws.com`;
    }
    if (next !== value) {
      translated.push({ phase, path, from: value, to: next });
      return next;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((entry, index) => translate(entry, `${path}.${index}`));
  if (value === null || typeof value !== "object" || value instanceof Date || value instanceof Uint8Array) return value;
  if (value.ResourceType === "AWS::IAM::RolePolicy" && /-TaskMountPolicy-[0-9A-F]+$/u.test(String(value.PhysicalResourceId))) {
    const policyName = typeof value.ResourceProperties === "string" ? JSON.parse(value.ResourceProperties).PolicyName : "eden-sessions";
    const to = `${policyName}|${names.stack}-task`;
    translated.push({ phase, path: `${path}.PhysicalResourceId`, from: value.PhysicalResourceId, to });
    value = { ...value, PhysicalResourceId: to };
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, translate(entry, path ? `${path}.${key}` : key)]));
}

async function call(kind, action, input, run, translateReply = false) {
  const at = Date.now();
  let reply;
  try {
    reply = await run();
  } catch (error) {
    const entry = { phase, kind, action, at, ms: Date.now() - at, ok: false, error: describe(error), request: input };
    const code = kind === "raw" ? entry.error.name : error?.code;
    if (!absence.has(code)) refused.push(entry);
    log.push(entry);
    throw error;
  }
  log.push({ phase, kind, action, at, ms: Date.now() - at, ok: true, request: input });
  if (action === "DescribeMountTargets") {
    for (const mount of reply.MountTargets ?? []) mounts.set(mount.MountTargetId, mount);
  }
  if (action === "DescribeMountTargetSecurityGroups") mountGroups.set(input.MountTargetId, reply.SecurityGroups);
  if (action === "DescribeTasks") {
    for (const task of reply.tasks ?? []) taskStates.add(`${task.lastStatus}/${task.desiredStatus}`);
  }
  if (action === "DescribeNetworkInterfaces") {
    const before = JSON.parse(JSON.stringify(reply.NetworkInterfaces));
    reply = { ...reply, NetworkInterfaces: reply.NetworkInterfaces.map((eni, index) => {
      if (eni.RequesterId !== "amazon-elb") throw new Error("Unexpected emulator network interface owner");
      return { ...eni, Attachment: { InstanceOwnerId: "amazon-elb" }, PrivateIpAddress: `10.66.${index + 1}.250` };
    }) };
    for (const mount of mounts.values()) {
      const groups = mountGroups.get(mount.MountTargetId);
      if (!groups) throw new Error("Missing emulator mount target security groups");
      reply.NetworkInterfaces.push({
        NetworkInterfaceId: mount.NetworkInterfaceId, OwnerId: account, VpcId: mount.VpcId,
        SubnetId: mount.SubnetId, PrivateIpAddress: mount.IpAddress, Status: "in-use",
        Groups: groups.map((GroupId) => ({ GroupId })),
      });
    }
    translated.push({ phase, path: "NetworkInterfaces", from: before, to: reply.NetworkInterfaces });
  }
  if (action === "DescribeTaskDefinition") {
    for (const container of reply.taskDefinition?.containerDefinitions ?? []) {
      if (JSON.stringify(container.entryPoint) === JSON.stringify(["node", "--input-type=commonjs", "-e", "--"])) {
        const entry = (await dist("eve-aws-entry.js")).EVE_AWS_ENTRY_SOURCE;
        container.entryPoint = ["node", "--input-type=commonjs", "-e", entry, "--"];
        translated.push({ phase, path: "taskDefinition.containerDefinitions.entryPoint[3]", from: "unresolved Fn::FindInMap omitted by emulator", to: `shipped entry (${Buffer.byteLength(entry)} bytes)` });
      }
    }
    for (const volume of reply.taskDefinition?.volumes ?? []) {
      const auth = volume.efsVolumeConfiguration?.authorizationConfig;
      if (auth && auth.iam === undefined) {
        auth.iam = "ENABLED";
        translated.push({ phase, path: "taskDefinition.volumes.efsVolumeConfiguration.authorizationConfig.iam", from: "absent", to: "ENABLED" });
      }
    }
  }
  return translateReply ? translate(reply) : reply;
}

const rawClients = new Map();
async function raw(service, command, input) {
  if (!rawClients.has(service)) rawClients.set(service, await sdk(service));
  const module = rawClients.get(service);
  const Client = module[Object.keys(module).find((key) => key.endsWith("Client") && !key.startsWith("_"))];
  const client = new Client({ region, endpoint, credentials, maxAttempts: 1 });
  try {
    return await call("raw", `${service}/${command}`, input, () => client.send(new module[`${command}Command`](input)));
  } finally {
    client.destroy();
  }
}

async function providerApi(config) {
  const { createAwsApi } = await dist("eve-aws-sdk.js");
  const api = await createAwsApi(config);
  const timed = async (kind, action, input) => {
    if (action === "RunTask") await permitEmulatorPull();
    return call(kind, action, input, () => api[kind](action, input), true);
  };
  return { ...api, read: (action, input) => timed("read", action, input), write: (action, input) => timed("write", action, input) };
}

let restorePull;
async function permitEmulatorPull() {
  const input = { RoleName: `${names.stack}-execution`, PolicyName: "eden-execution" };
  const original = await raw("client-iam", "GetRolePolicy", input);
  const policy = JSON.parse(decodeURIComponent(original.PolicyDocument));
  const statements = policy.Statement.filter((statement) => statement.Action?.includes("ecr:GetAuthorizationToken"));
  if (statements.length !== 1 || statements[0].Condition?.StringEquals?.["aws:RequestedRegion"] !== region) {
    throw new Error("Unexpected emulator execution role authorization policy");
  }
  delete statements[0].Condition;
  await raw("client-iam", "PutRolePolicy", { ...input, PolicyDocument: JSON.stringify(policy) });
  translated.push({ phase, path: "emulator IAM execution role ecr:GetAuthorizationToken Condition", from: { StringEquals: { "aws:RequestedRegion": region } }, to: "absent until job observation ends" });
  restorePull = () => raw("client-iam", "PutRolePolicy", { ...input, PolicyDocument: decodeURIComponent(original.PolicyDocument) });
}

async function until(label, observe, ready, seconds = 30) {
  const deadline = Date.now() + seconds * 1_000;
  let last;
  while (Date.now() < deadline) {
    last = await observe();
    if (ready(last)) return last;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`The emulator did not reach "${label}": ${JSON.stringify(last)}`);
}

const steps = [];
const report = (name, verdict, detail = "") => {
  steps.push({ step: name, verdict, detail });
  process.stdout.write(`| ${name} | ${verdict} | ${detail} |\n`);
};
const edenError = (error) => error !== null && typeof error === "object" && typeof error.code === "string" && error.source === "aws";

async function prerequisites() {
  phase = "setup";
  const { Vpc } = await raw("client-ec2", "CreateVpc", { CidrBlock: "10.66.0.0/16" });
  const vpc = Vpc.VpcId;
  await until("vpc available", async () => (await raw("client-ec2", "DescribeVpcs", { VpcIds: [vpc] })).Vpcs[0]?.State, (state) => state === "available");
  const zones = (await raw("client-ec2", "DescribeAvailabilityZones", { Filters: [{ Name: "state", Values: ["available"] }] })).AvailabilityZones
    .map((item) => item.ZoneName);
  const subnets = [];
  for (const [index, availabilityZone] of zones.slice(0, 2).entries()) {
    const { Subnet } = await raw("client-ec2", "CreateSubnet", { VpcId: vpc, CidrBlock: `10.66.${index + 1}.0/24`, AvailabilityZone: availabilityZone });
    subnets.push(Subnet.SubnetId);
  }
  await until("subnets available", async () => (await raw("client-ec2", "DescribeSubnets", { SubnetIds: subnets })).Subnets,
    (rows) => rows.length === 2 && rows.every((row) => row.State === "available"));
  const gateway = (await raw("client-ec2", "CreateInternetGateway", {})).InternetGateway.InternetGatewayId;
  await raw("client-ec2", "AttachInternetGateway", { VpcId: vpc, InternetGatewayId: gateway });
  await until("internet gateway attached", async () => (await raw("client-ec2", "DescribeInternetGateways", { InternetGatewayIds: [gateway] })).InternetGateways[0],
    (item) => item.Attachments?.[0]?.State === "available");
  const tables = (await raw("client-ec2", "DescribeRouteTables", { Filters: [{ Name: "vpc-id", Values: [vpc] }] })).RouteTables;
  const main = tables.find((table) => table.Associations?.some((item) => item.Main)) ?? tables[0];
  await raw("client-ec2", "CreateRoute", { RouteTableId: main.RouteTableId, DestinationCidrBlock: "0.0.0.0/0", GatewayId: gateway });
  // The emulator issues a DNS-validated certificate once its CNAME is published in a public hosted
  // zone the account holds. A name under a reserved label needs no registrar.
  const hostedZoneId = (await raw("client-route-53", "CreateHostedZone", { Name: zone, CallerReference: `eden-emulator-${Date.now()}` })).HostedZone.Id
    .replace(/^\/hostedzone\//u, "");
  const { CertificateArn } = await raw("client-acm", "RequestCertificate", { DomainName: hostname, ValidationMethod: "DNS", SubjectAlternativeNames: [hostname] });
  const record = (await raw("client-acm", "DescribeCertificate", { CertificateArn })).Certificate.DomainValidationOptions[0].ResourceRecord;
  await raw("client-route-53", "ChangeResourceRecordSets", { HostedZoneId: hostedZoneId, ChangeBatch: { Changes: [
    { Action: "UPSERT", ResourceRecordSet: { Name: record.Name, Type: record.Type, TTL: 300, ResourceRecords: [{ Value: record.Value }] } },
  ] } });
  await until("certificate issued", async () => (await raw("client-acm", "DescribeCertificate", { CertificateArn })).Certificate, (item) => item.Status === "ISSUED");
  return { account, region, vpc, subnets, hostname, certificateArn: CertificateArn };
}

async function deploy(config, selector, entrySource) {
  phase = "deploy";
  names = { stack: (await dist("eve-aws-contract.js")).awsStackName(selector) };
  const api = await providerApi(config);
  const { awsServingTransport } = await dist("eve-aws-serving.js");
  const { readAwsTarget } = await dist("eve-aws-inspect.js");
  const target = await readAwsTarget(api, config, selector, {});
  const envFile = join(work, `${selector.name}.env`);
  writeFileSync(envFile, "WORKFLOW_POSTGRES_URL=postgres://eden:eden@db.emulator.test:5432/eden?sslmode=verify-full\n");
  const { readEveRuntimeConfig } = await dist("eve-runtime-config.js");
  const runtimeConfig = await readEveRuntimeConfig(envFile, { cwd: work });
  const { validateAwsRuntimeConfig } = await dist("eve-aws-build.js");
  const configuration = await validateAwsRuntimeConfig(runtimeConfig);
  // The daemon cannot authenticate against the emulator's loopback endpoint, so the harness performs the exact
  // data-plane steps a Docker push performs — initiate, two upload parts, complete, put — through raw SDK calls.
  // Eden's publication reads the landed tag back through DescribeImages exactly as it does after a real push.
  const pushImage = async (reference, environment) => {
    if (typeof environment?.DOCKER_CONFIG !== "string" || !environment.DOCKER_CONFIG.includes("eden-aws-ecr-")) {
      throw new Error("The publication did not hand the push an ephemeral Docker configuration");
    }
    const match = /^(\d{12})\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/(.+):([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/u.exec(reference);
    if (!match) throw new Error(`Unexpected push reference ${reference}`);
    const [, registryId, repositoryName, imageTag] = match;
    const layer = randomBytes(6 * 1024 * 1024 + 1);
    const layerDigest = `sha256:${createHash("sha256").update(layer).digest("hex")}`;
    const scope = { registryId, repositoryName };
    const { uploadId } = await raw("client-ecr", "InitiateLayerUpload", scope);
    const parts = [];
    for (let start = 0; start < layer.length; start += 5 * 1024 * 1024) {
      const part = layer.subarray(start, Math.min(start + 5 * 1024 * 1024, layer.length));
      await raw("client-ecr", "UploadLayerPart", {
        ...scope, uploadId, partNumber: parts.length + 1, partFirstByte: start, partLastByte: start + part.length - 1,
        layerPartBlob: part,
      });
      parts.push({ partFirstByte: start, partLastByte: start + part.length - 1, partDigest: layerDigest });
    }
    await raw("client-ecr", "CompleteLayerUpload", { ...scope, uploadId, layerDigests: [layerDigest] });
    const configBytes = Buffer.from("{}");
    const manifest = JSON.stringify({
      schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: process.env.EDEN_AWS_EMULATOR_IMAGE, size: configBytes.length },
      layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: layerDigest, size: layer.length }],
    });
    await raw("client-ecr", "PutImage", { ...scope, imageTag, imageManifest: manifest, imageManifestMediaType: "application/vnd.oci.image.manifest.v1+json" });
  };
  const ready = {
    ok: true, imageDigest: process.env.EDEN_AWS_EMULATOR_IMAGE, imageReference: process.env.EDEN_AWS_EMULATOR_IMAGE,
    imageId: process.env.EDEN_AWS_EMULATOR_IMAGE, pushImage, checks: [],
    cleanup: { imageIdentity: "exact", imageRetained: true, verified: true, bootContainerRemoved: true },
    revalidate: async () => {}, dispose: async () => {},
  };
  const candidate = {
    generationId: `aws-${randomUUID()}`, sourceDigest: createHash("sha256").update("source").digest("hex"),
    outputDigest: createHash("sha256").update("output").digest("hex"),
  };
  const { deployAwsTransaction } = await dist("eve-aws-transaction.js");
  try {
    await deployAwsTransaction({ api, clock, serving: awsServingTransport() }, target, ready, runtimeConfig, candidate, configuration, entrySource,
      () => {});
    return { outcome: "promoted" };
  } catch (error) {
    if (!edenError(error)) throw error;
    return { outcome: "stopped", error: { code: error.code, message: error.message } };
  } finally {
    if (restorePull) {
      await restorePull();
      restorePull = undefined;
    }
    await ready.dispose();
  }
}

async function destroy(config, selector) {
  phase = "destroy";
  const api = await providerApi(config);
  const { destroyAwsTransaction } = await dist("eve-aws-destroy.js");
  try {
    let proof;
    await destroyAwsTransaction({ api, clock }, config, selector, {}, (value) => { proof = value; });
    return { outcome: "destroyed", proof };
  } catch (error) {
    if (!edenError(error)) throw error;
    return { outcome: "stopped", error: { code: error.code, message: error.message } };
  }
}

const selectorFor = (name) => ({ projectRoot: work, environment: "preview", name });
const outcome = (result) => result.outcome === "stopped" ? `${result.error.code}: ${result.error.message}` : JSON.stringify(result.proof ?? "promoted");
const between = (from, action) => log.slice(from).filter((entry) => entry.kind === action).map((entry) => entry.action.replace(/^client-[^/]+\//u, ""));
const summary = { emulator: settings.EDEN_AWS_EMULATOR_VERSION, engine: settings.EDEN_AWS_EMULATOR_ENGINE, imageId: settings.EDEN_AWS_EMULATOR_IMAGE, region, egressViolations: violations.length };

process.stdout.write("| Step | Verdict | Detail |\n| --- | --- | --- |\n");
try {
  phase = "scope";
  await (await providerApi({ account, region })).assertScope();
  report("STS GetCallerIdentity pin", "accepted", `account ${account}`);
  const config = await prerequisites();
  report("Prerequisites: VPC, two subnets, routed internet gateway, public zone, issued ACM certificate", "accepted", config.certificateArn);
  phase = "network";
  const api = await providerApi(config);
  await (await dist("eve-aws-network.js")).verifyAwsNetwork(config, api.read, Date.now);
  report("Preflight network and certificate reads", "accepted", `${log.filter((entry) => entry.phase === "network").length} reads`);
  phase = "names";
  const { readAwsTarget, inspectAwsTarget } = await dist("eve-aws-inspect.js");
  await inspectAwsTarget(api.read, await readAwsTarget(api, config, selectorFor("eden"), {}));
  report("Names-free inspection", "accepted", `${log.filter((entry) => entry.phase === "names").length} reads, all expected absences`);
  const from = log.length;
  const shipped = await deploy(config, selectorFor("eden"), (await dist("eve-aws-entry.js")).EVE_AWS_ENTRY_SOURCE);
  const shippedWrites = between(from, "write");
  report(`Deploy with the shipped entry (${log.length - from} calls, writes: ${shippedWrites.join(", ") || "none"})`, shipped.outcome, outcome(shipped));
  if (JSON.stringify(shippedWrites.filter((action) => ["CreateStack", "PutSecretValue", "UpdateStack", "RunTask"].includes(action))) !==
      JSON.stringify(["CreateStack", "PutSecretValue", "UpdateStack", "RunTask"]) ||
      shipped.error?.code !== "DEPLOY_INDETERMINATE" || !taskStates.has("RUNNING/RUNNING")) {
    throw new Error(`The shipped transaction did not reach the emulator's non-executing job: ${outcome(shipped)}`);
  }
  report("Migration job observation", "emulated", [...taskStates].join(" → "));
  const beforeDestroy = log.length;
  const destroyed = await destroy(config, selectorFor("eden"));
  report("Destroy of the deployed target", destroyed.outcome, outcome(destroyed));
  if (destroyed.error?.code !== "DEPLOY_INDETERMINATE" || between(beforeDestroy, "write").length !== 0) {
    throw new Error("Destroy did not retain the unproved running migration job without writing");
  }
  process.exitCode = refused.length === 0 ? 0 : 1;
} catch (error) {
  summary.harnessError = describe(error);
  process.exitCode = 2;
} finally {
  Object.assign(summary, { steps, translated, refused, seconds: Math.round((Date.now() - startedAt) / 1_000) });
  const faked = [...new Set(translated.map((entry) => entry.phase))];
  process.stdout.write(`\nEmulator fidelity adaptations: ${translated.length} field(s) in ${faked.length === 0 ? "no" : faked.join(", ")} phase(s).\n`);
  process.stdout.write(`Refused for reasons other than absence: ${refused.length}.\nEgress violations: ${violations.length}.\n`);
  process.stdout.write(`${summary.engine}. Image ID: ${summary.imageId}.\n`);
  for (const entry of refused) process.stdout.write(`REFUSED ${entry.phase} ${entry.action}: ${entry.error.name} ${entry.error.message ?? ""}\n`);
  for (const violation of violations) process.stdout.write(`EGRESS ${violation.where} ${violation.target}\n`);
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  const printable = log.map((entry) => {
    const { request, ...rest } = entry;
    return request !== null && typeof request === "object"
      ? { ...rest, request: Object.fromEntries(Object.entries(request).filter(([key]) => !hidden.has(key))) }
      : entry;
  });
  writeFileSync(join(work, "calls.json"), `${JSON.stringify(printable, null, 1)}\n`);
  if (violations.length > 0) process.exitCode = 70;
}

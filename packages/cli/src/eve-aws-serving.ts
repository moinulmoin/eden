import { resolveCname } from "node:dns/promises";
import { request } from "node:https";
import { isIPv4 } from "node:net";

import { type AwsData, type AwsRead, object, ownership, pages, rows } from "./eve-aws-api.js";
import type { AwsConfig } from "./eve-aws-config.js";
import { AWS_DIGEST, awsFailure, awsResourceNames, awsTags, type AwsDeployment } from "./eve-aws-contract.js";
import { awsArn, sameTags, tagMap } from "./eve-aws-stack.js";
import type { AwsStackInput } from "./eve-aws-template.js";
import { EveRuntimeConfigError } from "./eve-runtime-config.js";
import { EveCliError } from "./eve.js";

// Says only what failed: whether the candidate was quiesced is added once that is proved.
export function awsServingFailed(): EveCliError {
  return new EveCliError({
    code: "EVE_HEALTH_FAILED", source: "aws",
    message: "The exact AWS service did not prove its sole healthy task through the load balancer.",
    remediation: "Inspect the recorded ECS task, target health and configured HTTPS endpoint, then run eden deploy --target aws to deploy again " +
      "or eden destroy --target aws to remove the stack. Until then the load balancer and storage remain and can still incur charges.",
  });
}

function stated(error: unknown): EveCliError | undefined {
  if (error instanceof EveRuntimeConfigError) {
    return new EveCliError({ code: error.code, message: error.message, remediation: error.remediation, source: error.source ?? "aws" });
  }
  return error instanceof EveCliError ? error : undefined;
}

function unlisted(): EveCliError {
  return new EveCliError({
    code: "EVE_EXECUTION_FAILED", source: "aws", message: "The AWS command stopped without a verified outcome.",
    remediation: "Preserve the AWS generation receipts and inspect the failed checks before retrying the same selectors.",
  });
}

// A failure after activation once the exact candidate is proved quiesced and drained: the original answer, with what Eden did.
export function awsCandidateQuiesced(failure: unknown): EveCliError {
  const error = stated(failure) ?? unlisted();
  return new EveCliError({
    code: error.code, message: `${error.message} Eden quiesced the candidate to desired 0; it is not serving.`,
    remediation: error.remediation, source: error.source ?? "aws",
    diagnostics: [...error.diagnostics, { code: "AWS-QUIESCED", source: "aws",
      message: "Eden quiesced the unpromoted candidate to desired 0 and proved its tasks stopped and its network drained. " +
        "The load balancer and storage remain and can still incur charges until eden destroy --target aws." }],
  });
}

const NOT_QUIESCED = {
  "activation-unproved": (what: string) => `The deploy stopped after the activation was sent (${what}). ` +
    "Eden did not prove the activation's outcome, so the service may be at desired 1.",
  activated: (what: string) => `The deploy failed after activation (${what}) and Eden could not prove and quiesce the unpromoted candidate. ` +
    "The last state Eden proved is the activation at desired 1.",
  "promotion-uncertain": (what: string) => `The deploy failed while recording its promotion (${what}). The promotion may already name ` +
    "the candidate, so Eden did not quiesce it. The last state Eden proved is the activation at desired 1.",
} as const;

// A failure after the activation was sent when Eden cannot prove the candidate stopped: nothing more is changed blindly.
export function awsCandidateNotQuiesced(error: unknown, state: keyof typeof NOT_QUIESCED, cleanup?: unknown): EveCliError {
  const named = (value: unknown, fallback: string) => {
    const known = stated(value);
    return known === undefined ? [{ code: fallback, source: "aws" as const, message: "An unlisted error." }]
      : [...known.diagnostics, { code: known.code, source: "aws" as const, message: known.message }];
  };
  return new EveCliError({
    code: "DEPLOY_INDETERMINATE", source: "aws",
    message: `${NOT_QUIESCED[state](stated(error)?.code ?? "an unlisted error")} It may still serve and bill.`,
    remediation: "Keep AWS CURRENT and the journal. Run eden destroy --target aws, or eden deploy --target aws, with the same AWS config " +
      "and selectors: either reconciles the recorded activation and quiesces the exact candidate before any other change. " +
      "If it refuses, follow the AWS reconciliation steps in docs/troubleshooting.md. Until then the service may serve and bill.",
    diagnostics: [...named(error, "AWS-DEPLOY-FAILED"), ...(cleanup === undefined ? [] : named(cleanup, "AWS-QUIESCE-FAILED"))],
  });
}

export interface AwsTaskExpectation {
  readonly definition: string;
  readonly imageDigest: string;
  readonly release: string;
  readonly role: "service" | "connectivity" | "migration";
  readonly token?: string;
}

export interface AwsTaskProof {
  readonly arn: string;
  readonly definition: string;
  readonly service: boolean;
  readonly status: string;
  readonly desired: string;
  readonly exitCode?: number;
  readonly interfaceId?: string;
  readonly privateIp?: string;
}

export function rejectAwsFenceExit(task: AwsTaskProof, role: "serving" | "migration"): void {
  if (task.status !== "STOPPED") return;
  if (task.exitCode === 75) {
    throw awsFailure("EVE_AWS_FENCE_REFUSED",
      `The exact AWS ${role} task ${task.arn} exited 75. The wrapper refused startup or did not acquire the Postgres fence.`);
  }
  if (task.exitCode === 76) {
    throw awsFailure("EVE_AWS_FENCE_LOST", `The exact AWS ${role} task ${task.arn} exited 76 after losing its Postgres fence.`);
  }
}

export function proveAwsTask(
  input: AwsStackInput, task: AwsData, clusterArn: string, expected: AwsTaskExpectation,
): AwsTaskProof {
  const names = awsResourceNames(input.identity);
  const stem = awsArn(input.config, "ecs", `task/${names.cluster}/`);
  const { taskArn: arn, lastStatus: status, desiredStatus: desired } = task;
  const service = expected.role === "service";
  const group = service ? `service:${names.service}` : `eden-${expected.token ?? ""}`;
  const started = service ? typeof task.startedBy === "string" && /^ecs-svc\/\d{1,25}$/u.test(task.startedBy) : task.startedBy === expected.token;
  if (typeof arn !== "string" || !arn.startsWith(stem) || !/^[a-f0-9]{32}$/u.test(arn.slice(stem.length)) ||
      typeof status !== "string" || !["PROVISIONING", "PENDING", "ACTIVATING", "RUNNING", "DEACTIVATING", "STOPPING", "DEPROVISIONING", "STOPPED"].includes(status) ||
      (desired !== "RUNNING" && desired !== "STOPPED") || (status === "STOPPED" && desired !== "STOPPED") ||
      task.clusterArn !== clusterArn || task.taskDefinitionArn !== expected.definition || task.group !== group || !started ||
      task.launchType !== "FARGATE" || task.platformVersion !== "1.4.0" ||
      (task.capacityProviderName !== undefined && task.capacityProviderName !== "FARGATE") || task.enableExecuteCommand === true ||
      !sameTags(tagMap(task.tags, true), awsTags(input.identity, expected.role, expected.release, input.harnessTags))) {
    ownership("An ECS task does not match its exact native cluster, definition, lifecycle and release.");
  }
  const overrides = object(task.overrides);
  const container = service ? "eve" : expected.role;
  if ((task.overrides !== undefined && overrides === undefined) ||
      Object.keys(overrides ?? {}).some((key) => key !== "containerOverrides" && key !== "inferenceAcceleratorOverrides") ||
      rows(overrides?.inferenceAcceleratorOverrides, true).length !== 0 ||
      rows(overrides?.containerOverrides, true).some((part) => part.name !== container || Object.keys(part).some((key) => key !== "name"))) {
    throw awsFailure("EVE_AWS_DRIFT", "An ECS task has unplanned runtime overrides.");
  }
  const containers = rows(task.containers, true);
  const image = containers[0];
  if (containers.length > 1 || (image !== undefined && image.name !== container) ||
      (image?.imageDigest !== undefined && (typeof image.imageDigest !== "string" || !AWS_DIGEST.test(image.imageDigest) ||
        image.imageDigest !== expected.imageDigest)) ||
      ((status === "RUNNING" || status === "STOPPED") && (image === undefined || image.imageDigest !== expected.imageDigest))) {
    ownership("The task does not prove its planned single container and image manifest digest.");
  }
  if (status === "STOPPED" && image?.lastStatus !== "STOPPED") ownership("The exact container has not been proved stopped.");
  if (image?.exitCode !== undefined && (typeof image.exitCode !== "number" || !Number.isInteger(image.exitCode) ||
      image.exitCode < 0 || image.exitCode > 255)) {
    ownership("The task returned an invalid container exit status.");
  }
  const enis = rows(task.attachments, true).filter((item) => item.type === "ElasticNetworkInterface");
  const details = rows(enis[0]?.details, true);
  const byKey = new Map(details.map(({ name, value }) => [name, value]));
  const interfaceId = byKey.get("networkInterfaceId");
  const privateIp = byKey.get("privateIPv4Address");
  if (enis.length > 1 || byKey.size !== details.length ||
      (interfaceId !== undefined && (typeof interfaceId !== "string" || !/^eni-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u.test(interfaceId))) ||
      (privateIp !== undefined && (typeof privateIp !== "string" || !isIPv4(privateIp))) ||
      (status === "RUNNING" && (enis[0]?.status !== "ATTACHED" || interfaceId === undefined || privateIp === undefined))) {
    ownership("The task network attachment is incomplete or ambiguous.");
  }
  return {
    arn, status, desired, definition: expected.definition, service,
    ...(image?.exitCode === undefined ? {} : { exitCode: image.exitCode }),
    ...(typeof interfaceId === "string" ? { interfaceId } : {}),
    ...(typeof privateIp === "string" ? { privateIp } : {}),
  };
}

export async function proveAwsServingEni(
  input: AwsStackInput, read: AwsRead, task: AwsTaskProof, taskGroup: string, targets: readonly AwsData[],
): Promise<{ readonly eniId: string } | undefined> {
  const { config } = input;
  const { interfaceId, privateIp } = task;
  if (task.status !== "RUNNING" || task.desired !== "RUNNING" || interfaceId === undefined || privateIp === undefined) return undefined;
  const [first] = targets;
  const target = object(first?.Target);
  if (targets.length !== 1 || target?.Id !== privateIp || target.Port !== 8080) {
    if (targets.length !== 0) ownership("The target group contains an unproved backend instead of the exact serving task.");
    return undefined;
  }
  if (object(first?.TargetHealth)?.State !== "healthy") return undefined;
  const interfaces = await pages(read, "DescribeNetworkInterfaces", { NetworkInterfaceIds: [interfaceId] }, "NetworkInterfaces");
  const eni = interfaces[0];
  const groups = rows(eni?.Groups);
  const expected = [taskGroup, ...(config.dbSecurityGroup === undefined ? [] : [config.dbSecurityGroup])];
  if (interfaces.length !== 1 || eni?.NetworkInterfaceId !== interfaceId || eni.OwnerId !== config.account ||
      eni.VpcId !== config.vpc || !config.subnets.some((subnet) => subnet === eni.SubnetId) ||
      eni.Status !== "in-use" || eni.PrivateIpAddress !== privateIp ||
      groups.length !== expected.length || !expected.every((id) => groups.filter((group) => group.GroupId === id).length === 1)) {
    ownership("The registered ALB IP is not on the exact serving task's native ENI.");
  }
  return { eniId: interfaceId };
}

function healthyHttps(endpoint: string, hostname: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request({
      hostname: endpoint, servername: hostname, port: 443, path: "/eve/v1/health",
      headers: { Host: hostname }, rejectUnauthorized: true, agent: false, maxHeaderSize: 8192,
      signal: AbortSignal.timeout(8_000),
    }, (response) => {
      const chunks: Uint8Array[] = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > 16_384) response.destroy();
        else chunks.push(chunk);
      });
      response.on("error", () => resolve(false));
      response.on("close", () => resolve(false));
      response.on("end", () => {
        try {
          const result = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          resolve(response.statusCode === 200 && result?.ok === true && result.status === "ready" &&
            typeof result.workflowId === "string" && result.workflowId.trim().length !== 0);
        } catch {
          resolve(false);
        }
      });
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

export interface AwsServingTransport {
  readonly healthy: (endpoint: string, hostname: string) => Promise<boolean>;
  readonly cname: (hostname: string) => Promise<readonly string[]>;
}

export function awsServingTransport(): AwsServingTransport {
  return { healthy: healthyHttps, cname: resolveCname };
}

export async function awsPublicDns(transport: AwsServingTransport, config: AwsConfig, alb: string): Promise<AwsDeployment["dns"]> {
  const { hostname } = config;
  let timer: NodeJS.Timeout | undefined;
  try {
    const records = await Promise.race([
      transport.cname(hostname),
      new Promise<readonly string[]>((resolve) => { timer = setTimeout(() => resolve([]), 5000); }),
    ]).catch(() => []);
    const verified = records.length === 1 && records[0]?.toLowerCase().replace(/\.$/u, "") === alb &&
      await transport.healthy(hostname, hostname).catch(() => false);
    return { status: verified ? "verified" : "pending", record: { name: hostname, type: "CNAME", value: alb } };
  } finally {
    clearTimeout(timer);
  }
}

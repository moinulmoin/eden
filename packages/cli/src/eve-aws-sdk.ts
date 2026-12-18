import * as acm from "@aws-sdk/client-acm";
import * as autoscaling from "@aws-sdk/client-application-auto-scaling";
import * as cfn from "@aws-sdk/client-cloudformation";
import * as logs from "@aws-sdk/client-cloudwatch-logs";
import * as ec2 from "@aws-sdk/client-ec2";
import * as ecr from "@aws-sdk/client-ecr";
import * as ecs from "@aws-sdk/client-ecs";
import * as efs from "@aws-sdk/client-efs";
import * as elb from "@aws-sdk/client-elastic-load-balancing-v2";
import * as iam from "@aws-sdk/client-iam";
import * as secrets from "@aws-sdk/client-secrets-manager";
import { GetCallerIdentityCommand, type GetCallerIdentityCommandOutput, STSClient } from "@aws-sdk/client-sts";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { setTimeout as sleep } from "node:timers/promises";

import { type AwsApi, type AwsData, AwsRequestFailure, object } from "./eve-aws-api.js";
import { awsPartition, type AwsConfig } from "./eve-aws-config.js";
import { awsFailure } from "./eve-aws-contract.js";
import { EveCliError } from "./eve.js";

const services = [
  [cfn, "CloudFormationClient", "DescribeStacks DescribeStackEvents ListStackResources GetTemplate GetStackPolicy", "CreateStack UpdateStack DeleteStack"],
  [ecs, "ECSClient", "DescribeClusters DescribeServices DescribeTasks DescribeTaskDefinition DescribeServiceDeployments ListTagsForResource ListServices ListServiceDeployments ListTasks ListTaskDefinitions", "RunTask"],
  [ecr, "ECRClient", "DescribeRepositories ListTagsForResource ListImages BatchCheckLayerAvailability BatchGetImage GetRepositoryPolicy GetLifecyclePolicy", "InitiateLayerUpload UploadLayerPart CompleteLayerUpload PutImage BatchDeleteImage"],
  [secrets, "SecretsManagerClient", "DescribeSecret ListSecretVersionIds GetResourcePolicy ListSecrets", "PutSecretValue"],
  [logs, "CloudWatchLogsClient", "DescribeLogGroups ListTagsForResource", ""],
  [ec2, "EC2Client", "DescribeVpcs DescribeVpcAttribute DescribeSubnets DescribeAvailabilityZones DescribeRouteTables DescribeInternetGateways DescribeSecurityGroups DescribeSecurityGroupRules DescribeSecurityGroupReferences DescribeNetworkInterfaces", ""],
  [efs, "EFSClient", "DescribeFileSystems DescribeFileSystemPolicy DescribeAccessPoints DescribeMountTargets DescribeMountTargetSecurityGroups ListTagsForResource", ""],
  [elb, "ElasticLoadBalancingV2Client", "DescribeLoadBalancers DescribeLoadBalancerAttributes DescribeTargetGroups DescribeTargetGroupAttributes DescribeListeners DescribeListenerCertificates DescribeRules DescribeTags DescribeTargetHealth", ""],
  [iam, "IAMClient", "GetRole ListRolePolicies GetRolePolicy ListAttachedRolePolicies ListInstanceProfilesForRole", ""],
  [acm, "ACMClient", "DescribeCertificate", ""],
  [autoscaling, "ApplicationAutoScalingClient", "DescribeScalableTargets", ""],
] as const;

const methods = new Map<string, { readonly service: (typeof services)[number]; readonly write: boolean; readonly command: string }>();
for (const service of services) {
  for (const action of service[2].split(" ")) {
    const name = action === "ListTagsForResource" ? `${service[1].replace("Client", "")}:${action}` : action;
    methods.set(name, { service, write: false, command: action });
  }
  for (const action of service[3].split(" ").filter(Boolean)) methods.set(action, { service, write: true, command: action });
}

interface TransportClient {
  send(command: object, options: { readonly abortSignal: AbortSignal }): Promise<unknown>;
}

type Credentials = Awaited<ReturnType<ReturnType<typeof defaultProvider>>>;

export function createAwsApi(config: AwsConfig): AwsApi {
  const proxy = Object.keys(process.env).filter((key) => /^(?:(?:https?|all|no)_proxy|node_use_(?:env_)?proxy)$/iu.test(key) &&
    process.env[key] !== undefined).sort();
  if (proxy.length !== 0) {
    throw new EveCliError({
      code: "EVE_AWS_ACCESS_FAILED", source: "aws", message: `AWS does not use ambient proxy variables: ${proxy.join(", ")}.`,
      remediation: "Unset the listed proxy variables and rerun preflight from a host with direct AWS access.",
    });
  }
  if (Object.keys(process.env).some((key) => /^(?:AWS_ENDPOINT_URL(?:_|$)|AWS_EC2_METADATA_SERVICE_ENDPOINT$)|^NODE_TLS_REJECT_UNAUTHORIZED$/u.test(key) &&
      process.env[key] !== undefined) || (config.profile === undefined && (process.env.AWS_PROFILE || process.env.AWS_DEFAULT_PROFILE))) {
    throw awsFailure("EVE_AWS_ACCESS_FAILED", "Remove ambient AWS endpoint, TLS or profile overrides before selecting this target.");
  }
  const clientConfig = {
    region: config.region,
    ignoreConfiguredEndpointUrls: true,
    useDualstackEndpoint: false,
    useFipsEndpoint: false,
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 15_000 },
  };
  const provider = config.profile === undefined
    ? defaultProvider({ clientConfig })
    : fromIni({ profile: config.profile, clientConfig });
  // One client per credentials object: a client per verification resolved DNS and shook TLS again on every
  // forced check, and one failed lookup after a burst of connections ended a live deploy.
  let sts: STSClient | undefined;
  let stsCredentials: Credentials | undefined;
  const transportKinds = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_SOCKET", "TimeoutError"]);
  const parts = (error: unknown) => {
    const data = object(error) as Record<string, unknown> | undefined;
    const meta = object(data?.$metadata) as Record<string, unknown> | undefined;
    return {
      name: typeof data?.name === "string" ? data.name : "Error",
      code: typeof data?.code === "string" ? data.code : "",
      status: typeof meta?.httpStatusCode === "number" ? meta.httpStatusCode : undefined,
      message: String(data?.message ?? ""),
    };
  };
  const transient = (error: unknown): boolean => {
    const { name, code, status, message } = parts(error);
    return transportKinds.has(code) || transportKinds.has(name) || status === 429 || (status ?? 0) >= 500 ||
      /throttl|slowdown|requestlimitexceeded/iu.test(`${name} ${message}`);
  };
  const describe = (error: unknown): string => {
    const { name, code, status, message } = parts(error);
    const text = message.replace(/\b[A-Za-z0-9+/=]{20,}\b/gu, (token: string) => /[A-Z0-9]/u.test(token) ? "[redacted]" : token).slice(0, 200);
    return `${name}${code ? ` ${code}` : ""}${status === undefined ? "" : ` HTTP ${status}`}: ${text}`;
  };
  const accessFailure = (message: string, diagnostic: string, kind: string, remediation: string) => new EveCliError({
    code: "EVE_AWS_ACCESS_FAILED", source: "aws", message, remediation, diagnostics: [{ code: diagnostic, message: kind, source: "aws" }],
  });
  let credentials: Credentials | undefined;
  let verified: Credentials | undefined;
  let verification: Promise<void> | undefined;
  let principal: string | undefined;
  const pin = async (force = false): Promise<Credentials> => {
    if (credentials === undefined || credentials.expiration !== undefined && credentials.expiration.getTime() - Date.now() < 60_000) {
      credentials = await provider().catch((error: unknown) => {
        const kind = describe(error);
        throw accessFailure("The selected AWS credentials are unavailable.", "AWS-CREDENTIALS-UNAVAILABLE", kind,
          "Restore the selected AWS credentials, then rerun preflight.");
      });
    }
    const selected = credentials;
    if (force || selected !== verified) {
      if (verification === undefined) {
        verification = (async () => {
          if (sts === undefined || stsCredentials !== selected) {
            sts?.destroy();
            stsCredentials = selected;
            sts = new STSClient({ ...clientConfig, credentials: selected });
          }
          let identity: GetCallerIdentityCommandOutput | undefined;
          for (let attempt = 0; identity === undefined; attempt++) {
            if (attempt !== 0) await sleep(250);
            try {
              identity = await sts.send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(20_000) });
            } catch (error: unknown) {
              const kind = describe(error);
              if (!transient(error) || attempt >= 2) {
                const credential = /ExpiredToken|InvalidClientTokenId|InvalidAccessKeyId|SignatureDoesNotMatch|RequestExpired|AccessDenied/u.test(kind);
                const cause = credential
                  ? { code: "AWS-CREDENTIALS-REJECTED", message: `STS rejected the selected AWS credentials: ${kind}`,
                    remediation: "Refresh the selected AWS credentials and allow sts:GetCallerIdentity for the principal, then rerun preflight." }
                  : { code: "AWS-STS-UNREACHABLE", message: `STS could not be reached to verify the selected AWS credentials: ${kind}`,
                    remediation: "Check that this host can reach AWS STS for the selected region over HTTPS and that AWS STS is available, then rerun preflight." };
                throw accessFailure(cause.message, cause.code, kind, cause.remediation);
              }
            }
          }
          const arn = identity.Arn ?? "";
          const start = `arn:${awsPartition(config.region)}:`;
          const fields = arn.split(":");
          const nextPrincipal = identity.UserId?.split(":")[0];
          if (identity.Account !== config.account || !arn.startsWith(start) ||
              (fields[2] !== "iam" && fields[2] !== "sts") || fields[4] !== config.account ||
              !nextPrincipal || (principal !== undefined && principal !== nextPrincipal)) {
            throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "STS did not prove the pinned AWS account and principal.");
          }
          principal = nextPrincipal;
          verified = selected;
        })().finally(() => { verification = undefined; });
      }
      await verification;
      if (selected !== verified) return pin();
    }
    return selected;
  };
  const clients = new Map<string, TransportClient>();
  const send = async (action: string, input: Readonly<AwsData>, write: boolean): Promise<AwsData> => {
    const binding = methods.get(action);
    if (binding?.write !== write) throw awsFailure("EVE_AWS_ACCESS_FAILED", "The AWS operation is outside the provider's request set.");
    const [module, name] = binding.service;
    const exports = module as unknown as Record<string, unknown>;
    let client = clients.get(name);
    if (client === undefined) {
      const Client = exports[name] as new (options: typeof clientConfig & { credentials: typeof pin }) => TransportClient;
      client = new Client({ ...clientConfig, credentials: () => pin() });
      clients.set(name, client);
    }
    const Command = exports[`${binding.command}Command`] as new (request: Readonly<AwsData>) => object;
    try {
      const result = object(await client.send(new Command(input), { abortSignal: AbortSignal.timeout(20_000) }));
      if (result === undefined) throw new Error();
      return result;
    } catch (error: unknown) {
      if (error instanceof EveCliError) throw error;
      throw new AwsRequestFailure(error);
    }
  };
  return {
    async assertScope() { await pin(true); },
    read: (action, input) => send(action, input, false),
    write: (action, input) => send(action, input, true),
  };
}

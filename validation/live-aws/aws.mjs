import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const managerKey = "dev.eden.harness.manager";
export const runKey = "dev.eden.harness.run";
export const expiryKey = "dev.eden.harness.expires";
export const managerValue = "eden-aws-live";
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export class AwsScopeError extends Error {}
export class AwsPageError extends Error {}
export class EvidenceTimeout extends Error {}

export function harnessTags(runId, expiresAt) {
  return { [managerKey]: managerValue, [runKey]: runId, [expiryKey]: expiresAt };
}

export function tagList(tags) {
  return Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
}

export function tagsOf(tags) {
  assert(Array.isArray(tags));
  const result = Object.create(null);
  for (const tag of tags) {
    assert(typeof tag?.Key === "string" && tag.Key && typeof tag.Value === "string" && !Object.hasOwn(result, tag.Key));
    result[tag.Key] = tag.Value;
  }
  return result;
}

export function tagObject(tags) {
  assert(tags && typeof tags === "object" && !Array.isArray(tags));
  return tagsOf(tagList(tags));
}

export function sameTags(left, right) {
  return Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every((key) => left[key] === right[key]);
}

const profileName = /^[a-zA-Z0-9_.@+-]{1,128}$/u;
const standardRegion = /^[a-z]{2}-[a-z]+-[1-9][0-9]*$/u;
const twelveDigits = /^\d{12}$/u;

export async function readConfig(path, live) {
  const source = await readFile(path, "utf8");
  const config = JSON.parse(source);
  const keys = [...source.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?/gsu)]
    .filter(([, , colon]) => colon).map(([, key]) => JSON.parse(key));
  assert(new Set(keys).size === keys.length);
  const liveFields = ["vpc", "subnets", "hostname", "certificateArn", "cfnRoleArn", "fixtureProfile"];
  assert(config && typeof config === "object" && !Array.isArray(config) &&
    Object.keys(config).every((key) => ["account", "region", "profile", ...liveFields].includes(key)));
  assert(typeof config.account === "string" && twelveDigits.test(config.account) &&
    typeof config.region === "string" && standardRegion.test(config.region) &&
    typeof config.profile === "string" && profileName.test(config.profile));
  if (config.fixtureProfile !== undefined) {
    assert(typeof config.fixtureProfile === "string" && profileName.test(config.fixtureProfile) &&
      config.fixtureProfile !== config.profile);
  }
  if (live) {
    const labels = typeof config.hostname === "string" ? config.hostname.split(".") : [];
    assert(labels.length > 1 && config.hostname.length <= 128 &&
      labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) && /^[a-z]+$/u.test(labels.at(-1)));
    assert(typeof config.vpc === "string" && /^vpc-(?:[0-9a-f]{8}|[0-9a-f]{17})$/u.test(config.vpc) &&
      Array.isArray(config.subnets) && config.subnets.length === 2 && config.subnets[0] !== config.subnets[1] &&
      config.subnets.every((id) => typeof id === "string" && /^subnet-(?:[0-9a-f]{8}|[0-9a-f]{17})$/u.test(id)));
    assert(config.fixtureProfile && arnSuffix(config, "acm", config.certificateArn, /^certificate\/[0-9a-f-]{36}$/u));
    if (config.cfnRoleArn !== undefined) assert(arnSuffix(config, "iam", config.cfnRoleArn, /^role\/[\w+=,.@/-]+$/u));
  }
  return config;
}

const loaders = {
  cfn: async () => (await import("@aws-sdk/client-cloudformation")).CloudFormation,
  ec2: async () => (await import("@aws-sdk/client-ec2")).EC2,
  ecr: async () => (await import("@aws-sdk/client-ecr")).ECR,
  ecs: async () => (await import("@aws-sdk/client-ecs")).ECS,
  efs: async () => (await import("@aws-sdk/client-efs")).EFS,
  elb: async () => (await import("@aws-sdk/client-elastic-load-balancing-v2")).ElasticLoadBalancingV2,
  iam: async () => (await import("@aws-sdk/client-iam")).IAM,
  logs: async () => (await import("@aws-sdk/client-cloudwatch-logs")).CloudWatchLogs,
  rds: async () => (await import("@aws-sdk/client-rds")).RDS,
  secrets: async () => (await import("@aws-sdk/client-secrets-manager")).SecretsManager,
  sts: async () => (await import("@aws-sdk/client-sts")).STS,
};

export async function createAws(scope, profile) {
  if (Object.keys(process.env).some((key) =>
    /^(?:AWS_ENDPOINT_URL(?:_|$)|AWS_CA_BUNDLE$|AWS_CONFIG_FILE$|AWS_SHARED_CREDENTIALS_FILE$|NODE_EXTRA_CA_CERTS$)/iu.test(key)) ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "1") {
    throw new AwsScopeError("CLIENT_OVERRIDE");
  }
  for (const key of ["AWS_REGION", "AWS_DEFAULT_REGION"]) {
    if (process.env[key] !== undefined && process.env[key] !== scope.region) throw new AwsScopeError("REGION_OVERRIDE");
  }
  const { fromIni } = await import("@aws-sdk/credential-providers");
  const clientConfig = {
    region: scope.region, maxAttempts: 1, ignoreConfiguredEndpointUrls: true,
    useFipsEndpoint: false, useDualstackEndpoint: false,
  };
  const credentials = await fromIni({ profile, clientConfig })();
  const clients = new Map();
  return {
    region: scope.region,
    async call(service, operation, input) {
      if (!clients.has(service)) {
        clients.set(service, loaders[service]().then((Client) => new Client({ ...clientConfig, credentials })));
      }
      const client = await clients.get(service);
      return client[operation](input, { abortSignal: globalThis.AbortSignal.timeout(25_000) });
    },
  };
}

export async function pinScope(aws, scope) {
  if (aws.region !== scope.region) throw new AwsScopeError("REGION_MISMATCH");
  const identity = await aws.call("sts", "getCallerIdentity", {});
  if (identity?.Account !== scope.account) throw new AwsScopeError("ACCOUNT_MISMATCH");
  if (typeof identity.Arn !== "string" ||
    !(identity.Arn.startsWith(`arn:aws:sts::${scope.account}:assumed-role/`) ||
      identity.Arn.startsWith(`arn:aws:iam::${scope.account}:user/`)) ||
    typeof identity.UserId !== "string" || !/^(?:AROA[A-Z0-9]+:.+|AIDA[A-Z0-9]+)$/u.test(identity.UserId)) {
    throw new AwsScopeError("PRINCIPAL_UNSUPPORTED");
  }
  return identity.UserId.split(":")[0];
}

export function arnSuffix(scope, service, arn, pattern) {
  const prefix = `arn:aws:${service}:${service === "iam" ? "" : scope.region}:${scope.account}:`;
  if (typeof arn !== "string" || !arn.startsWith(prefix)) return null;
  const suffix = arn.slice(prefix.length);
  return pattern.test(suffix) ? suffix : null;
}

export async function pages(aws, service, operation, input, key, requestToken = "NextToken", responseToken = requestToken) {
  const results = [];
  const seen = new Set();
  let token;
  do {
    const page = await aws.call(service, operation, { ...input, ...(token === undefined ? {} : { [requestToken]: token }) });
    if (!Array.isArray(page?.[key])) throw new AwsPageError("PAGE_ITEMS_MISSING");
    results.push(...page[key]);
    token = page[responseToken];
    if (page.IsTruncated !== undefined && page.IsTruncated !== (token !== undefined)) throw new AwsPageError("PAGE_CURSOR_INVALID");
    if (token !== undefined) {
      if (typeof token !== "string" || !token || seen.size >= 999 || seen.has(token)) throw new AwsPageError("PAGE_CURSOR_INVALID");
      seen.add(token);
    }
  } while (token !== undefined);
  return results;
}

export function isAwsError(error, name, status) {
  return error?.name === name && error.$metadata?.httpStatusCode === status;
}

export function refersTo(error, pattern, id) {
  return (error.message?.match(pattern) ?? []).every((reference) => reference === id);
}

export async function until(read, { timeout = 180_000, interval = 2_000 } = {}) {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    if (Date.now() >= end) break;
    await delay(interval);
  } while (Date.now() <= end);
  throw new EvidenceTimeout("Evidence did not appear before the deadline.");
}

export function entrypoint(url) {
  return process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === url;
}

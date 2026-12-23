import { GetCallerIdentityCommand, type GetCallerIdentityCommandOutput, STSClient } from "@aws-sdk/client-sts";
import * as lightsail from "@aws-sdk/client-lightsail";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { type AwsApi, type AwsData, AwsRequestFailure, awsFailureKind, awsFailureShown, object } from "./eve-aws-api.js";
import { awsPartition } from "./eve-aws-config.js";
import { awsFailure } from "./eve-aws-contract.js";
import type { EveLightsailConfig } from "./eve-lightsail-contract.js";
import { EveCliError } from "./eve.js";

// The transport for the Lightsail small-server slice: STS plus the Lightsail client and nothing else, as normal
// dependencies of the published package. The identity verification of eve-aws-sdk.ts (named profile or
// environment/workload credentials only, never an implicit default profile; the signing credentials verified
// through STS; account, partition and principal pinned) is carried over unchanged in behavior.

const reads = "GetInstance GetStaticIp GetInstanceAccessDetails GetInstanceSnapshots";
const writes = "CreateInstances AllocateStaticIp AttachStaticIp PutInstancePublicPorts EnableAddOn DeleteInstance ReleaseStaticIp";

const methods = new Map<string, { readonly write: boolean; readonly command: string }>();
for (const action of reads.split(" ")) methods.set(action, { write: false, command: action });
for (const action of writes.split(" ")) methods.set(action, { write: true, command: action });

// The IAM actions behind the request set, for the least-permission policy file. A test proves the policy matches.
// TagResource is never called on its own: CreateInstances carries the birth tag, and AWS's authorization
// reference lists TagResource as a required dependent action of it — without the grant the create is denied.
export const LIGHTSAIL_REQUEST_ACTIONS: readonly string[] = [
  "sts:GetCallerIdentity",
  "lightsail:TagResource",
  ...[...reads.split(" "), ...writes.split(" ")].map((action) => `lightsail:${action}`),
];

type Credentials = Awaited<ReturnType<ReturnType<typeof defaultProvider>>>;

type ClientConfig = {
  region: string;
  ignoreConfiguredEndpointUrls: true;
  useDualstackEndpoint: false;
  useFipsEndpoint: false;
  maxAttempts: 1;
  requestHandler: { connectionTimeout: number; requestTimeout: number };
};

function accessFailure(message: string, diagnostic: string, detail: string, remediation: string): EveCliError {
  return new EveCliError({
    code: "EVE_LS_ACCESS_FAILED", source: "aws", message, remediation, diagnostics: [{ code: diagnostic, message: detail, source: "aws" }],
  });
}

// The ambient-environment guards every AWS use crosses: proxies, endpoint overrides and the implicit AWS_PROFILE
// are all refused rather than honored, so the selection is only ever --profile or the environment/workload chain.
export function assertLightsailAmbientClean(profile: string | undefined): void {
  const proxy = Object.keys(process.env).filter((key) => /^(?:(?:https?|all|no)_proxy|node_use_(?:env_)?proxy)$/iu.test(key) &&
    process.env[key] !== undefined).sort();
  if (proxy.length !== 0) {
    throw awsFailure("EVE_LS_ACCESS_FAILED", `AWS does not use ambient proxy variables: ${proxy.join(", ")}.`);
  }
  if (Object.keys(process.env).some((key) => /^(?:AWS_ENDPOINT_URL(?:_|$)|AWS_EC2_METADATA_SERVICE_ENDPOINT$)|^NODE_TLS_REJECT_UNAUTHORIZED$/u.test(key) &&
      process.env[key] !== undefined) || (profile === undefined && (process.env.AWS_PROFILE || process.env.AWS_DEFAULT_PROFILE))) {
    throw awsFailure("EVE_LS_ACCESS_FAILED", "Remove ambient AWS endpoint, TLS or profile overrides before selecting this target.");
  }
}

export function lightsailClientConfig(region: string): ClientConfig {
  return {
    region,
    ignoreConfiguredEndpointUrls: true,
    useDualstackEndpoint: false,
    useFipsEndpoint: false,
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 15_000 },
  };
}

// Without a named profile, credentials come only from the environment or a workload role: the chain reads no
// shared credential or config file, so a default profile there is never selected on its own.
export function lightsailCredentialProvider(profile: string | undefined, clientConfig: ClientConfig): () => Promise<Credentials> {
  const noSharedFile = join(tmpdir(), `eden-ls-no-shared-file-${randomUUID()}`);
  return profile === undefined
    ? defaultProvider({ clientConfig, filepath: noSharedFile, configFilepath: noSharedFile })
    : fromIni({ profile, clientConfig });
}

// Resolve the credential chain once, exactly as the api does; failures map to the same access failure.
export async function loadLightsailCredentials(profile: string | undefined, clientConfig: ClientConfig): Promise<Credentials> {
  const provider = lightsailCredentialProvider(profile, clientConfig);
  return provider().catch((error: unknown) => {
    throw profile === undefined
      ? accessFailure("No AWS credentials came from the environment or a workload role, and Eden does not use a default profile.",
        "AWS-CREDENTIALS-UNAVAILABLE", awsFailureShown(awsFailureKind(error)),
        "Pass --profile <name> of the AWS profile Eden should use, or provide credentials in the environment or through a workload role, then rerun the same command.")
      : accessFailure("The selected AWS credentials are unavailable.", "AWS-CREDENTIALS-UNAVAILABLE", awsFailureShown(awsFailureKind(error)),
        "Restore the selected AWS credentials, then rerun the same command.");
  });
}

export interface AwsCallerIdentity {
  readonly account: string;
  readonly arn: string;
  readonly userId: string;
}

// Verify credentials through STS once: the pinned account, partition and principal come back, or a stable access
// failure names the rejection. Used by the config resolution before the api exists.
export async function verifyLightsailCaller(credentials: Credentials, clientConfig: ClientConfig): Promise<AwsCallerIdentity> {
  const sts = new STSClient({ ...clientConfig, credentials });
  try {
    const deadline = AbortSignal.timeout(20_000);
    let identity: GetCallerIdentityCommandOutput | undefined;
    for (let attempt = 0; identity === undefined; attempt++) {
      if (attempt !== 0) await sleep(250);
      try {
        identity = await sts.send(new GetCallerIdentityCommand({}), { abortSignal: deadline });
      } catch (error: unknown) {
        const cause = awsFailureKind(error);
        if (cause.credential || !cause.transient || attempt >= 2) {
          const rejected = cause.credential ? { code: "AWS-CREDENTIALS-REJECTED", message: "STS rejected the selected AWS credentials",
            remediation: "Refresh the selected AWS credentials and allow sts:GetCallerIdentity for the principal, then rerun the same command." }
            : !cause.transient ? { code: "AWS-STS-REFUSED", message: "STS refused to verify the selected AWS credentials",
              remediation: "Check AWS STS service health for the selected region and the account's access, then rerun the same command." }
            : { code: "AWS-STS-UNREACHABLE", message: "STS could not be reached to verify the selected AWS credentials",
              remediation: "Check that this host can reach AWS STS for the selected region over HTTPS and that AWS STS is available, then rerun the same command." };
          throw accessFailure(`${rejected.message}: ${awsFailureShown(cause)}`, rejected.code, awsFailureShown(cause), rejected.remediation);
        }
      }
    }
    const arn = identity.Arn ?? "";
    return { account: identity.Account ?? "", arn, userId: identity.UserId ?? "" };
  } finally {
    sts.destroy();
  }
}

export function createLightsailApi(config: EveLightsailConfig): AwsApi {
  assertLightsailAmbientClean(config.profile);
  const clientConfig = lightsailClientConfig(config.region);
  let sts: STSClient | undefined;
  let stsCredentials: Credentials | undefined;
  const kind = awsFailureKind;
  const shown = awsFailureShown;
  let credentials: Credentials | undefined;
  let verified: Credentials | undefined;
  let verification: Promise<void> | undefined;
  let principal: string | undefined;
  const pin = async (force = false): Promise<Credentials> => {
    if (credentials === undefined || credentials.expiration !== undefined && credentials.expiration.getTime() - Date.now() < 60_000) {
      credentials = await loadLightsailCredentials(config.profile, clientConfig);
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
          const deadline = AbortSignal.timeout(20_000);
          let identity: GetCallerIdentityCommandOutput | undefined;
          for (let attempt = 0; identity === undefined; attempt++) {
            if (attempt !== 0) await sleep(250);
            try {
              identity = await sts.send(new GetCallerIdentityCommand({}), { abortSignal: deadline });
            } catch (error: unknown) {
              const cause = kind(error);
              if (cause.credential || !cause.transient || attempt >= 2) {
                const rejected = cause.credential ? { code: "AWS-CREDENTIALS-REJECTED", message: "STS rejected the selected AWS credentials",
                  remediation: "Refresh the selected AWS credentials and allow sts:GetCallerIdentity for the principal, then rerun the same command." }
                  : !cause.transient ? { code: "AWS-STS-REFUSED", message: "STS refused to verify the selected AWS credentials",
                    remediation: "Check AWS STS service health for the selected region and the account's access, then rerun the same command." }
                  : { code: "AWS-STS-UNREACHABLE", message: "STS could not be reached to verify the selected AWS credentials",
                    remediation: "Check that this host can reach AWS STS for the selected region over HTTPS and that AWS STS is available, then rerun the same command." };
                throw accessFailure(`${rejected.message}: ${shown(cause)}`, rejected.code, shown(cause), rejected.remediation);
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
            throw awsFailure("EVE_LS_SCOPE_MISMATCH", "STS did not prove the pinned AWS account and principal.");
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
  interface TransportClient {
    send(command: object, options: { readonly abortSignal: AbortSignal }): Promise<unknown>;
  }
  let client: TransportClient | undefined;
  const send = async (action: string, input: Readonly<AwsData>, write: boolean): Promise<AwsData> => {
    const binding = methods.get(action);
    if (binding?.write !== write) throw awsFailure("EVE_LS_ACCESS_FAILED", "The AWS operation is outside the provider's request set.");
    if (client === undefined) {
      client = new lightsail.LightsailClient({ ...clientConfig, credentials: () => pin() }) as unknown as TransportClient;
    }
    const exports = lightsail as unknown as Record<string, unknown>;
    const Command = exports[`${binding.command}Command`] as new (request: Readonly<AwsData>) => object;
    try {
      const result = object(await client.send(new Command(input), { abortSignal: AbortSignal.timeout(20_000) }));
      if (result === undefined) throw new Error();
      return result;
    } catch (error: unknown) {
      if (error instanceof EveCliError) throw error;
      throw new AwsRequestFailure(error, action);
    }
  };
  return {
    async assertScope() { await pin(true); },
    read: (action, input) => send(action, input, false),
    write: (action, input) => send(action, input, true),
  };
}

import { randomBytes } from "node:crypto";

import { awsPartition } from "./eve-aws-config.js";
import { awsFailure } from "./eve-aws-contract.js";

// The Lightsail small-server target: one instance, one static IP, automatic snapshots. Resource names are fixed
// per target, so the create write itself is the cross-folder claim; a random birth value in the server's tags,
// recorded before the first write, is the proof of ownership after a lost reply. There is no config file: the
// caller resolves the profile, region and account from --region, --profile, the AWS environment and STS.
// Facts: reports/EDEN-131.md (live test, 2026-12-22).

export const LS_BLUEPRINT_ID = "ubuntu_24_04";
export const LS_BUNDLE_ID = "small_3_0";
export const LS_BUNDLE_PRICE_USD_MONTHLY = 12;

// Shown before anything is created. The static IP is free while attached; a detached one bills $0.005/hour.
export const LS_PRICE_TEXT =
  `This creates a Lightsail server (2 GB memory, 60 GB disk) for $${LS_BUNDLE_PRICE_USD_MONTHLY}/month in your AWS account, ` +
  "plus automatic daily snapshots at $0.05 per GB-month of stored snapshot data (about $0.50/month for 10 GB; the newest seven are kept, and later ones are charged only for changed data). " +
  "The static IP is free while attached and is released on destroy.";

export const LS_AUTOSNAPSHOT_TIME_UTC = "03:00";
export const LS_BIRTH_TAG_KEY = "eden-birth";

// AWS's own cidrListAliases entry: its browser-ssh infrastructure, which is also how the service itself reaches
// sshd to witness the host keys GetInstanceAccessDetails returns. Port 22 carries it whenever the keys may still
// need witnessing; it never widens access for the caller's own ssh — that is the caller's /32 or nothing.
export const LS_CONNECT_ALIAS = "lightsail-connect";

// The session directory prefix under the system temp root, kept short: the control socket path must stay well under the unix socket limit.
export const LS_SESSION_PREFIX = "edl-";

export const LS_ACCOUNT_PATTERN = /^\d{12}$/u;
export const LS_REGION_PATTERN = /^(?:[a-z]{2}|eusc)(?:-[a-z][a-z0-9]*)+-[1-9]\d*$/u;
export const LS_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._+=,@-]{0,127}$/u;
// The birth value: random per target record, recorded before the first write, carried in the server's birth tag.
// After a lost create reply the server is ours only if its tag carries exactly the recorded value.
export const LS_BIRTH_VALUE = /^[a-f0-9]{16}$/u;

export interface EveLightsailConfig {
  readonly profile?: string;
  readonly account: string;
  readonly region: string;
}

// Validation for the resolved selection: --region/--profile values and the account STS proved.
export function validateLightsailConfig(config: EveLightsailConfig): EveLightsailConfig {
  if (config.profile !== undefined && !LS_PROFILE_PATTERN.test(config.profile)) {
    throw awsFailure("EVE_LS_CONFIG_INVALID", "The AWS profile must be a nonempty profile name.");
  }
  if (!LS_ACCOUNT_PATTERN.test(config.account)) {
    throw awsFailure("EVE_LS_CONFIG_INVALID", "The AWS account must be a 12-digit string.");
  }
  if (!LS_REGION_PATTERN.test(config.region)) {
    throw awsFailure("EVE_LS_CONFIG_INVALID", "The AWS region must be an AWS region name.");
  }
  return config;
}

export interface EveLightsailNames {
  readonly instance: string;
  readonly staticIp: string;
}

// One fixed name per target per resource, derived from the selectors alone. Lightsail resource names must be unique
// within each AWS Region in the account (AWS Lightsail User Guide), so the create write itself is the shared claim.
export function lightsailNames(selector: { readonly environment: string; readonly name: string }): EveLightsailNames {
  const instance = `eden-${selector.name}-${selector.environment}`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,100}$/u.test(instance)) {
    throw awsFailure("EVE_LS_CONFIG_INVALID", "The Lightsail target name is not a valid Lightsail resource name.");
  }
  return { instance, staticIp: `${instance}-ip` };
}

// A random birth value for a fresh target record.
export function lightsailBirth(): string {
  return randomBytes(8).toString("hex");
}

// An ARN belongs to the pinned scope only when its partition, region and account match exactly. Lightsail resource
// types are capitalized in the resource section (Instance/, StaticIp/).
export function lightsailArnInScope(arn: unknown, config: EveLightsailConfig, resource: "Instance" | "StaticIp"): arn is string {
  if (typeof arn !== "string") return false;
  const stem = `arn:${awsPartition(config.region)}:lightsail:${config.region}:${config.account}:${resource}/`;
  return arn.startsWith(stem) && arn.length > stem.length && !/[\s]/u.test(arn);
}

export function strictIpv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255 &&
    (part === "0" || !part.startsWith("0")));
}

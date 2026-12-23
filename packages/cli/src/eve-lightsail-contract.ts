import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";

import { awsPartition } from "./eve-aws-config.js";
import { awsFailure } from "./eve-aws-contract.js";

// The Lightsail small-server target: one instance, one static IP, automatic snapshots. Nothing here is reachable
// from the public CLI yet; the wiring lands with the server engine. Resource names are fixed per target, so the
// create write itself is the cross-folder, cross-person claim on the target; a random birth value in the server's
// tags, recorded before the first write, is the proof of ownership after a lost reply. Facts behind every
// behavior: reports/EDEN-131.md (live Lightsail test, 2026-12-22).

export const LS_BLUEPRINT_ID = "ubuntu_24_04";
export const LS_BUNDLE_ID = "small_3_0";
export const LS_BUNDLE_PRICE_USD_MONTHLY = 12;

// Shown before anything is created. The static IP is free while attached; a detached one bills $0.005/hour.
export const LS_PRICE_TEXT =
  `This creates a Lightsail server (2 GB memory, 60 GB disk) for $${LS_BUNDLE_PRICE_USD_MONTHLY}/month in your AWS account, ` +
  "plus automatic daily snapshots at $0.05 per GB-month of disk (worst case about $3/month, less for a mostly empty disk). " +
  "The static IP is free while attached and is released on destroy.";

export const LS_AUTOSNAPSHOT_TIME_UTC = "03:00";
export const LS_BIRTH_TAG_KEY = "eden-birth";

// The session directory prefix under the system temp root, kept short: the control socket path must stay well under the unix socket limit.
export const LS_SESSION_PREFIX = "edl-";

const ACCOUNT = /^\d{12}$/u;
const REGION = /^(?:[a-z]{2}|eusc)(?:-[a-z][a-z0-9]*)+-[1-9]\d*$/u;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9 ._+=,@-]{0,127}$/u;
// The birth value: random per target record, recorded before the first write, carried in the server's birth tag.
// After a lost create reply the server is ours only if its tag carries exactly this recorded value.
export const LS_BIRTH_VALUE = /^[a-f0-9]{16}$/u;

const CONFIG_FIELDS = new Set(["profile", "account", "region"]);

export interface EveLightsailConfig {
  readonly profile?: string;
  readonly account: string;
  readonly region: string;
}

function invalid(message: string): never {
  throw awsFailure("EVE_LS_CONFIG_INVALID", message);
}

export function parseLightsailConfig(text: string): EveLightsailConfig {
  if (Buffer.byteLength(text, "utf8") > 4 * 1024) invalid("The AWS config exceeds 4 KiB.");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    invalid("The AWS config must be valid JSON.");
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    invalid("The AWS config must be a single JSON object.");
  }
  const fields = data as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !CONFIG_FIELDS.has(key))) {
    invalid("The AWS config may carry only profile, account and region.");
  }
  const { profile, account, region } = fields;
  if (profile !== undefined && (typeof profile !== "string" || !PROFILE.test(profile))) {
    invalid("AWS config profile must be a nonempty profile name.");
  }
  if (typeof account !== "string" || !ACCOUNT.test(account)) invalid("AWS config account must be a 12-digit string.");
  if (typeof region !== "string" || !REGION.test(region)) invalid("AWS config region must be an AWS region name.");
  return { account, region, ...(profile === undefined ? {} : { profile }) };
}

export async function readLightsailConfig(cwd: string, path: string): Promise<EveLightsailConfig> {
  if (path.length === 0) invalid("Supply a path to the nonsecret AWS config.");
  try {
    const file = await open(resolve(cwd, path), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) invalid("The AWS config must be a regular file.");
      return parseLightsailConfig(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === "EveCliError") throw error;
    invalid("The AWS config could not be read as UTF-8 JSON.");
  }
}

export interface EveLightsailNames {
  readonly instance: string;
  readonly staticIp: string;
}

// One fixed name per target per resource, derived from the selectors alone. Lightsail resource names must be
// unique within each AWS Region in the account (AWS Lightsail User Guide, "Create Linux/Unix instances"), so the
// create write itself is the shared claim: the service refuses a second server under the same name.
export function lightsailNames(selector: { readonly environment: string; readonly name: string }): EveLightsailNames {
  const instance = `eden-${selector.name}-${selector.environment}`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,100}$/u.test(instance)) invalid("The Lightsail target name is not a valid Lightsail resource name.");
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

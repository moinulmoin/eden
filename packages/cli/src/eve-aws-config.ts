import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";

import { awsFailure } from "./eve-aws-contract.js";

const MAX_CONFIG_BYTES = 16 * 1024;
const ACCOUNT = /^\d{12}$/u;
const REGION = /^(?:[a-z]{2}|eusc)(?:-[a-z][a-z0-9]*)+-[1-9]\d*$/u;
const VPC = /^vpc-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const SUBNET = /^subnet-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const SECURITY_GROUP = /^sg-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const CERTIFICATE_ARN = /^arn:([a-z-]+):acm:([a-z0-9-]+):(\d{12}):certificate\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const ROLE_ARN = /^arn:([a-z-]+):iam::(\d{12}):role\/((?:[A-Za-z0-9_+=,.@-]+\/)*)([A-Za-z0-9_+=,.@-]{1,64})$/u;
const PARTITIONS: Readonly<Record<string, string>> = {
  cn: "aws-cn", "us-gov": "aws-us-gov", "us-iso": "aws-iso", "us-isob": "aws-iso-b",
  "eu-isoe": "aws-iso-e", "us-isof": "aws-iso-f", eusc: "aws-eusc",
};

const FIELDS = new Set(["profile", "account", "region", "vpc", "subnets", "hostname", "certificateArn", "dbSecurityGroup", "cfnRoleArn"]);

export interface AwsConfig {
  readonly profile?: string;
  readonly account: string;
  readonly region: string;
  readonly vpc: string;
  readonly subnets: readonly [string, string];
  readonly hostname: string;
  readonly certificateArn: string;
  readonly dbSecurityGroup?: string;
  readonly cfnRoleArn?: string;
}

export function awsPartition(region: string): string {
  const prefix = /^(cn|us-gov|us-isob?|us-isof|eu-isoe|eusc)-/u.exec(region)?.[1];
  return PARTITIONS[prefix ?? ""] ?? "aws";
}

export function isAwsHostname(hostname: string): boolean {
  const labels = hostname.split(".");
  return hostname.length <= 128 && labels.length >= 2 &&
    labels.every((label) => HOST_LABEL.test(label)) && /^[a-z]+$/u.test(labels.at(-1) ?? "");
}

function invalid(message: string): never {
  throw awsFailure("EVE_AWS_CONFIG_INVALID", message);
}

export function parseAwsConfig(text: string): AwsConfig {
  if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) invalid("The AWS config exceeds 16 KiB.");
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
  if (Object.keys(fields).some((key) => !FIELDS.has(key))) {
    invalid("The AWS config contains an unknown field. Use only the documented nonsecret fields.");
  }
  const { profile, account, region, vpc, subnets, hostname, certificateArn, dbSecurityGroup, cfnRoleArn } = fields;
  if (profile !== undefined && (typeof profile !== "string" || profile.trim() !== profile ||
      !/^[A-Za-z0-9][A-Za-z0-9 ._+=,@-]{0,127}$/u.test(profile))) {
    invalid("AWS config profile must be a nonempty profile name.");
  }
  if (typeof account !== "string" || !ACCOUNT.test(account)) invalid("AWS config account must be a 12-digit string.");
  if (typeof region !== "string" || !REGION.test(region)) invalid("AWS config region must be an AWS region name.");
  if (typeof vpc !== "string" || !VPC.test(vpc)) invalid("AWS config vpc must be a VPC ID.");
  if (!Array.isArray(subnets) || subnets.length !== 2) invalid("AWS config subnets must contain two subnet IDs.");
  const [first, second]: unknown[] = subnets;
  if (typeof first !== "string" || typeof second !== "string" || !SUBNET.test(first) || !SUBNET.test(second) || first === second) {
    invalid("AWS config subnets must contain two distinct subnet IDs.");
  }
  if (typeof hostname !== "string" || !isAwsHostname(hostname)) {
    invalid("AWS config hostname must be a lower-case DNS name accepted by an ALB host rule: at most 128 characters with a letter-only final label.");
  }
  if (dbSecurityGroup !== undefined && (typeof dbSecurityGroup !== "string" || !SECURITY_GROUP.test(dbSecurityGroup))) {
    invalid("AWS config dbSecurityGroup must be a client security group ID.");
  }
  const certificate = typeof certificateArn === "string" && CERTIFICATE_ARN.exec(certificateArn);
  if (typeof certificateArn !== "string" || !certificate) invalid("AWS config certificateArn must be an ACM certificate ARN.");
  const role = typeof cfnRoleArn === "string" && ROLE_ARN.exec(cfnRoleArn);
  if (cfnRoleArn !== undefined && (typeof cfnRoleArn !== "string" || !role || (role[3]?.length ?? 0) > 511 ||
      role.slice(3).join("").split("/").some((segment) => segment === "." || segment === ".."))) {
    invalid("AWS config cfnRoleArn must be an IAM role ARN.");
  }
  const seen = new Set<string>();
  for (const [token, colon] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"(\s*:)?/gu)) {
    if (colon === undefined) continue;
    const key = JSON.parse(token.slice(0, -colon.length)) as string;
    if (seen.has(key)) invalid("The AWS config contains a duplicate key.");
    seen.add(key);
  }
  const partition = awsPartition(region);
  if (certificate[1] !== partition || certificate[2] !== region || certificate[3] !== account) {
    throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "AWS config certificateArn does not match the configured account, region and partition.");
  }
  if (role && (role[1] !== partition || role[2] !== account)) {
    throw awsFailure("EVE_AWS_SCOPE_MISMATCH", "AWS config cfnRoleArn does not match the configured account and partition.");
  }
  return {
    account, region, vpc, subnets: [first, second], hostname, certificateArn,
    ...(profile === undefined ? {} : { profile }),
    ...(dbSecurityGroup === undefined ? {} : { dbSecurityGroup }),
    ...(cfnRoleArn === undefined ? {} : { cfnRoleArn }),
  };
}

export async function readAwsConfig(cwd: string, path: string): Promise<AwsConfig> {
  if (path.length === 0) invalid("Supply a path to the nonsecret AWS config.");
  let text: string;
  try {
    const file = await open(resolve(cwd, path), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) invalid("The AWS config must be a regular file.");
      const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > MAX_CONFIG_BYTES) invalid("The AWS config exceeds 16 KiB.");
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
    } finally {
      await file.close();
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === "EveCliError") throw error;
    invalid("The AWS config could not be read as UTF-8 JSON.");
  }
  return parseAwsConfig(text);
}

import { constants } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

import { awsFailure } from "./eve-aws-contract.js";
import { isWithin, type EveCredentialCaptureFile } from "./eve-packaging.js";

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

function sdkPath(path: string): string {
  return resolve(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
}

// The sections below mirror the credential resolution of the pinned AWS SDK for
// Node.js (@smithy/core 3.x parseIni/getConfigData/mergeConfigFiles and
// @aws-sdk/credential-provider-ini 3.x resolveProfileData), because only the
// files the SDK can read for this run may decide what Eden protects.

const INI_PREFIX_KEY = /^([\w-]+)\s(["'])?([\w@+.%:/-]+)\2$/u;
const INI_SECTION_TYPES = new Set(["profile", "sso-session", "services"]);
const INI_BLOCKLIST = new Set(["__proto__", "profile __proto__"]);

type AwsIniFile = Record<string, Record<string, string>>;

function parseAwsIni(text: string): AwsIniFile {
  const map: AwsIniFile = Object.create(null) as AwsIniFile;
  let currentSection: string | undefined;
  let currentSubSection: string | undefined;
  for (const iniLine of text.split(/\r?\n/u)) {
    const trimmedLine = (iniLine.split(/(^|\s)[;#]/u)[0] ?? "").trim();
    const isSection = trimmedLine.startsWith("[") && trimmedLine.endsWith("]");
    if (isSection) {
      currentSection = undefined;
      currentSubSection = undefined;
      const sectionName = trimmedLine.substring(1, trimmedLine.length - 1);
      const matches = INI_PREFIX_KEY.exec(sectionName);
      if (matches !== null) {
        const [, prefix, , name] = matches;
        if (prefix !== undefined && name !== undefined && INI_SECTION_TYPES.has(prefix)) {
          currentSection = `${prefix}.${name}`;
        }
      } else {
        currentSection = sectionName;
      }
      if (INI_BLOCKLIST.has(sectionName)) throw new Error(`invalid profile name ${sectionName}`);
    } else if (currentSection !== undefined) {
      const indexOfEqualsSign = trimmedLine.indexOf("=");
      if (indexOfEqualsSign > 0) {
        const name = trimmedLine.substring(0, indexOfEqualsSign).trim();
        const value = trimmedLine.substring(indexOfEqualsSign + 1).trim();
        if (value === "") {
          currentSubSection = name;
        } else {
          if (currentSubSection !== undefined && iniLine.trimStart() === iniLine) currentSubSection = undefined;
          const section = map[currentSection] ?? (map[currentSection] = Object.create(null) as Record<string, string>);
          section[currentSubSection === undefined ? name : `${currentSubSection}.${name}`] = value;
        }
      }
    }
  }
  return map;
}

function awsIniConfigData(data: AwsIniFile): AwsIniFile {
  const out: AwsIniFile = Object.create(null) as AwsIniFile;
  if (data.default !== undefined) out.default = data.default;
  for (const [key, value] of Object.entries(data)) {
    const separator = key.indexOf(".");
    if (separator === -1) continue;
    const prefix = key.substring(0, separator);
    if (!INI_SECTION_TYPES.has(prefix)) continue;
    out[prefix === "profile" ? key.substring(separator + 1) : key] = value;
  }
  return out;
}

function mergeAwsIni(configFile: AwsIniFile, credentialsFile: AwsIniFile): AwsIniFile {
  const merged: AwsIniFile = Object.create(null) as AwsIniFile;
  for (const file of [configFile, credentialsFile]) {
    for (const [key, values] of Object.entries(file)) {
      if (merged[key] !== undefined) Object.assign(merged[key], values);
      else merged[key] = { ...values };
    }
  }
  return merged;
}

interface AwsCredentialReference {
  readonly source: string;
  readonly path: string;
}

// File-looking tokens of a credential_process command: the process runs on this
// host during credential resolution, so every file it names must be protected.
function credentialProcessFiles(command: string): string[] {
  const files: string[] = [];
  for (const match of command.matchAll(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+)/gu)) {
    let token = match[0];
    if ((token.startsWith('"') && token.endsWith('"') && token.length > 1) ||
        (token.startsWith("'") && token.endsWith("'") && token.length > 1)) {
      token = token.slice(1, -1);
    }
    if (token.startsWith("/") || token.startsWith("~/")) files.push(token);
  }
  return files;
}

interface AwsCredentialChain {
  readonly references: AwsCredentialReference[];
  readonly sso: boolean;
  readonly loginSession: boolean;
}

function awsCredentialChain(profiles: AwsIniFile, start: string): AwsCredentialChain {
  const references: AwsCredentialReference[] = [];
  const visited = new Set<string>();
  let sso = false;
  let loginSession = false;
  let current: string | undefined = start;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const data: Record<string, string> | undefined = profiles[current];
    if (data === undefined) break;
    if (typeof data.web_identity_token_file === "string") {
      references.push({ source: `web_identity_token_file of profile ${current}`, path: sdkPath(data.web_identity_token_file) });
    }
    if (typeof data.credential_process === "string") {
      for (const file of credentialProcessFiles(data.credential_process)) {
        references.push({ source: `credential_process of profile ${current}`, path: sdkPath(file) });
      }
    }
    if (typeof data.sso_start_url === "string" || typeof data.sso_account_id === "string" ||
        typeof data.sso_session === "string" || typeof data.sso_region === "string" ||
        typeof data.sso_role_name === "string") {
      sso = true;
    }
    if (data.login_session !== undefined) loginSession = true;
    current = typeof data.role_arn === "string" && typeof data.source_profile === "string" && data.credential_source === undefined
      ? data.source_profile
      : undefined;
  }
  return { references, sso, loginSession };
}

async function readIni(path: string): Promise<AwsIniFile> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return Object.create(null) as AwsIniFile;
  try {
    return parseAwsIni(text);
  } catch {
    return Object.create(null) as AwsIniFile;
  }
}

interface AwsCredentialScan {
  readonly references: AwsCredentialReference[];
  readonly cacheDirectories: AwsCredentialReference[];
}

// Cache directories the SDK reads token files from, resolved as the pinned SDK resolves
// them: SSO tokens under the home directory's .aws/sso/cache with no override, login
// tokens under AWS_LOGIN_CACHE_DIRECTORY or the home directory's .aws/login/cache.
function awsCredentialCacheDirectories(chain: AwsCredentialChain): AwsCredentialReference[] {
  const directories: AwsCredentialReference[] = [];
  if (chain.sso) {
    directories.push({ source: "SSO credential cache of the profile chain", path: join(homedir(), ".aws", "sso", "cache") });
  }
  if (chain.loginSession) {
    const configured = process.env.AWS_LOGIN_CACHE_DIRECTORY;
    directories.push({
      source: "login_session credential cache of the profile chain",
      path: configured === undefined ? join(homedir(), ".aws", "login", "cache") : resolve(configured),
    });
  }
  return directories;
}

async function scanAwsCredentials(profile: string | undefined): Promise<AwsCredentialScan> {
  const references: AwsCredentialReference[] = [];
  for (const key of ["AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"]) {
    const value = process.env[key];
    if (value !== undefined && value !== "") references.push({ source: key, path: sdkPath(value) });
  }
  if (profile === undefined) return { references, cacheDirectories: [] };
  const credentialsPath = sdkPath(process.env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), ".aws", "credentials"));
  const configPath = sdkPath(process.env.AWS_CONFIG_FILE || join(homedir(), ".aws", "config"));
  references.push(
    { source: "AWS_SHARED_CREDENTIALS_FILE", path: credentialsPath },
    { source: "AWS_CONFIG_FILE", path: configPath },
  );
  const [credentials, config] = await Promise.all([readIni(credentialsPath), readIni(configPath)]);
  const profiles = mergeAwsIni(awsIniConfigData(config), credentials);
  const chain = awsCredentialChain(profiles, profile);
  references.push(...chain.references);
  return { references, cacheDirectories: awsCredentialCacheDirectories(chain) };
}

export interface AwsCredentialFile extends EveCredentialCaptureFile {
  readonly lexicalPath: string;
}

// The project is copied into the image, so the files the AWS SDK reads for credentials must live outside it.
// The set is resolved with the SDK's own rules once per command: the shared files when a profile is named,
// every web_identity_token_file and credential_process file the selected profile reaches through source_profile,
// and the token files the environment names. A path that is missing or unreadable is refused, because Eden
// cannot prove which file the SDK will read.
export async function resolveAwsCredentialFiles(profile: string | undefined): Promise<AwsCredentialFile[]> {
  const files: AwsCredentialFile[] = [];
  const seen = new Set<string>();
  const scan = await scanAwsCredentials(profile);
  // A cache directory holds one token file per session; every file currently in it is one
  // the SDK can read. The files join the capture set as they are, unreadable ones included:
  // their identity is what the capture refuses, and a cache file the SDK cannot read fails
  // the SDK's own load, not this guard.
  for (const directory of scan.cacheDirectories) {
    const entries = await readdir(directory.path).catch(() => undefined);
    if (entries === undefined) {
      const stats = await stat(directory.path).catch(() => undefined);
      if (stats !== undefined) {
        throw awsFailure("EVE_AWS_CREDENTIALS_UNREADABLE",
          `${directory.source} at ${directory.path} cannot be read as a directory, so Eden cannot prove which files the AWS SDK reads for credentials.`);
      }
      continue;
    }
    for (const entry of entries) {
      const stats = await stat(join(directory.path, entry), { bigint: true }).catch(() => undefined);
      if (stats === undefined || !stats.isFile()) continue;
      const canonicalPath = await realpath(join(directory.path, entry)).catch(() => undefined);
      if (canonicalPath === undefined) continue;
      const key = `${stats.dev}:${stats.ino}`;
      if (seen.has(key)) continue;
      seen.add(key);
      files.push({ source: `${directory.source}`, lexicalPath: join(directory.path, entry), dev: stats.dev, ino: stats.ino, canonicalPath });
    }
  }
  for (const reference of scan.references) {
    if (seen.has(reference.path)) continue;
    seen.add(reference.path);
    const stats = await stat(reference.path, { bigint: true }).catch(() => undefined);
    const canonicalPath = stats === undefined ? undefined : await realpath(reference.path).catch(() => undefined);
    let readable = false;
    if (stats !== undefined && stats.isFile()) {
      const handle = await open(reference.path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
      if (handle !== undefined) {
        readable = true;
        await handle.close();
      }
    }
    if (stats === undefined || !readable || canonicalPath === undefined) {
      throw awsFailure("EVE_AWS_CREDENTIALS_UNREADABLE",
        `${reference.source} cannot be read as a regular file, so Eden cannot prove which files the AWS SDK reads for credentials.`);
    }
    files.push({ source: reference.source, lexicalPath: reference.path, dev: stats.dev, ino: stats.ino, canonicalPath });
  }
  return files;
}

export async function refuseAwsCredentialsInProject(projectRoot: string, profile: string | undefined): Promise<AwsCredentialFile[]> {
  const scan = await scanAwsCredentials(profile);
  // A token-cache directory inside the project is refused even when it does not exist yet:
  // the SDK writes refreshed tokens into it, and the project is copied into the image.
  for (const directory of scan.cacheDirectories) {
    const canonicalPath = await realpath(directory.path).catch(() => "");
    const inside = [directory.path, canonicalPath].find((candidate) => candidate !== "" && isWithin(projectRoot, candidate));
    if (inside !== undefined) {
      throw awsFailure("EVE_AWS_CREDENTIALS_IN_PROJECT",
        `${directory.source} resolves inside the project at ${relative(projectRoot, inside) || "."}, and the project is copied into the image.`);
    }
  }
  const files = await resolveAwsCredentialFiles(profile);
  // The shared files' paths are checked even when no profile is named: the SDK cannot read them in this
  // run, but an ambient variable that points inside the project is never a safe input. They are not in
  // the capture set and are not required to exist unless the SDK can read them.
  const checked: [string, string, string][] = files.map((file) => [file.source, file.lexicalPath, file.canonicalPath]);
  if (profile === undefined) {
    for (const [source, path] of [
      ["AWS_SHARED_CREDENTIALS_FILE", sdkPath(process.env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), ".aws", "credentials"))],
      ["AWS_CONFIG_FILE", sdkPath(process.env.AWS_CONFIG_FILE || join(homedir(), ".aws", "config"))],
      ...(process.env.AWS_LOGIN_CACHE_DIRECTORY !== undefined
        ? [["AWS_LOGIN_CACHE_DIRECTORY", resolve(process.env.AWS_LOGIN_CACHE_DIRECTORY)] as [string, string]]
        : []),
    ] as const) {
      if (checked.some(([, lexical]) => lexical === path)) continue;
      checked.push([source, path, await realpath(path).catch(() => "")]);
    }
  }
  for (const [source, lexicalPath, canonicalPath] of checked) {
    const inside = [lexicalPath, canonicalPath].find((candidate) => candidate !== "" && isWithin(projectRoot, candidate));
    if (inside !== undefined) {
      throw awsFailure("EVE_AWS_CREDENTIALS_IN_PROJECT",
        `${source} resolves inside the project at ${relative(projectRoot, inside) || "."}, and the project is copied into the image.`);
    }
  }
  return files;
}

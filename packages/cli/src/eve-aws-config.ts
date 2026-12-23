// What the retired JSON config file shared with the Lightsail small server: the region's partition, and the
// guard that keeps every file the AWS SDK can read for credentials out of the project, because the project is
// copied into the image. The JSON config file itself is gone with the Fargate target.

import { constants } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

import { awsFailure } from "./eve-aws-contract.js";
import { isWithin, type EveCredentialCaptureFile } from "./eve-packaging.js";

const PARTITIONS: Readonly<Record<string, string>> = {
  cn: "aws-cn", "us-gov": "aws-us-gov", "us-iso": "aws-iso", "us-isob": "aws-iso-b",
  "eu-isoe": "aws-iso-e", "us-isof": "aws-iso-f", eusc: "aws-eusc",
};

export function awsPartition(region: string): string {
  const prefix = /^(cn|us-gov|us-isob?|us-isof|eu-isoe|eusc)-/u.exec(region)?.[1];
  return PARTITIONS[prefix ?? ""] ?? "aws";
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
  const optional = new Set(["AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE"]);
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
    if (stats === undefined) {
      // A file that does not exist is never read: the shared credentials and config files are both optional in
      // the SDK's chain (either one alone can carry a complete profile), so their absence proves nothing bad.
      // A file the chain actually requires — a web identity token or a credential process — fails the SDK's own
      // load; the capture set holds only what exists.
      if (optional.has(reference.source)) continue;
      throw awsFailure("EVE_AWS_CREDENTIALS_UNREADABLE",
        `${reference.source} at ${reference.path} does not exist, and the selected credential chain reads it.`);
    }
    if (!readable || canonicalPath === undefined) {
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

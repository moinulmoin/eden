import {
  createHash,
  randomUUID,
} from "node:crypto";
import {
  execFile,
} from "node:child_process";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  promisify,
} from "node:util";
import { dockerInspectAbsent } from "./eve-docker-inspect.js";
import { dockerBuildStubLine } from "./eve-docker-sandbox.js";
import {
  EVE_HOST_ENVIRONMENT as HOST_ENVIRONMENT,
  EVE_START_COMMAND as START_COMMAND,
  type EveRuntimeInputIdentity,
} from "./eve-runtime-config.js";
import type { EveGenerationStateWriter } from "./eve-target-state.js";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

const execFileAsync = promisify(execFile);

export type EvePackagingCode =
  | "ROOT_INVALID"
  | "UNSUPPORTED_TOOLCHAIN"
  | "EVE_VERSION_UNSUPPORTED"
  | "DEPENDENCY_AMBIGUITY"
  | "SOURCE_RACE"
  | "EVE_BUILD_FAILED"
  | "EVE_ENV_FILE_SOURCE_ALIAS"
  | "EVE_AWS_CREDENTIALS_IN_PROJECT"
  | "EVE_SANDBOX_PROVIDER"
  | "UNSUPPORTED_EVE_OUTPUT"
  | "RUNTIME_CLOSURE_INCOMPLETE"
  | "SECRET_EXCLUSION_FAILED"
  | "DOCKER_PLATFORM_BLOCKED"
  | "UNSUPPORTED_HOST_REQUIREMENT"
  | "EVE_HEALTH_FAILED"
  | "WORLD_MIGRATION_FAILED"
  | "CLEANUP_UNVERIFIED";

export interface EveCredentialCaptureFile {
  /**
   * A file the AWS SDK reads for credentials in this run, resolved by the
   * AWS provider with the SDK's own rules. Capture refuses a project file
   * with the same device and inode or the same canonical path.
   */
  readonly source: string;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly canonicalPath: string;
}

export interface EveRuntimeConfigExclusion {
  /**
   * This path is opaque. The packaging worker only uses its lexical identity
   * to exclude it from a copied snapshot and never opens or stats it.
   */
  readonly envFilePath?: string;
  readonly envFileIdentity?: { readonly dev: number | bigint; readonly ino: number | bigint };
  readonly credentialFiles?: readonly EveCredentialCaptureFile[];
  /**
   * The deployment-safety seam owns this identity. It may represent the
   * explicit env file and parsed runtime configuration without exposing values.
   */
  readonly inputIdentity?: string | EveRuntimeInputIdentity;
  readonly readInputIdentity?: () =>
    | string
    | EveRuntimeInputIdentity
    | Promise<string | EveRuntimeInputIdentity>;
  readonly variableNames?: readonly string[];
  readonly redactionRegistered?: boolean;
}

export interface EveNodeImage {
  readonly reference: string;
  readonly digest: string;
}

export type EvePackageManager = "pnpm" | "npm";
export type EveInstallCommand =
  | readonly ["corepack", "pnpm", "install", "--frozen-lockfile"]
  | readonly ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"];

export interface EveProjectBuilderRequest {
  readonly generationRoot: string;
  readonly snapshotRoot: string;
  readonly inputManifestPath: string;
  readonly dockerfilePath: string | undefined;
  readonly packageManagerVersion: string;
  readonly installCommand: EveInstallCommand;
  readonly buildCommand: readonly ["./node_modules/.bin/eve", "build"];
  readonly platform: "linux/amd64";
  readonly sourceDigest: string;
  /**
   * The builder must execute only from this Eden-owned immutable snapshot.
   * It is metadata for builders and test seams, not a permission to read the
   * authored project root.
   */
  readonly buildContext: "immutable-snapshot";
}

export interface EveProjectBuilderResult {
  readonly eveVersion?: string;
  readonly imageId?: string;
  readonly imagePlatform?: "linux/amd64";
  readonly imageReference?: string;
  readonly imageDigest?: string;
}

export interface EveProjectBuilder {
  readonly nodeImage?: EveNodeImage;
  build(request: EveProjectBuilderRequest): Promise<EveProjectBuilderResult>;
  discard?(result: EveProjectBuilderResult): Promise<void>;
}

export interface EveProjectSnapshotOptions {
  readonly projectRoot: string;
  readonly allowDockerSandbox?: boolean;
  /**
   * This must identify one new Eden-owned generation directory. The function
   * refuses an existing directory and never writes to a prior generation.
   */
  readonly artifactRoot: string;
  readonly builder: EveProjectBuilder;
  readonly runtimeConfig?: EveRuntimeConfigExclusion;
  readonly nodeImage?: EveNodeImage;
}

export interface EveProjectFile {
  readonly relativePath: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly mode: number;
}

export interface EveProjectInputManifest {
  readonly version: 1;
  readonly requestedRoot: string;
  readonly canonicalRoot: string;
  readonly projectId: string;
  readonly packageManager: EvePackageManager;
  readonly packageManagerVersion: string;
  readonly packageJsonSha256: string;
  readonly lockfileSha256: string;
  readonly sourceDigest: string;
  readonly files: readonly EveProjectFile[];
  readonly excludedRelativePaths: readonly string[];
  readonly runtimeConfigInputIdentity?: string;
  readonly runtimeVariableNames: readonly string[];
}

export interface EveProjectSnapshot {
  readonly generationId: string;
  readonly path: string;
  readonly sha256: string;
  readonly includedFileCount: number;
  readonly excludedCategories: readonly string[];
  readonly sourceRaceChecked: boolean;
}

export interface EveProjectOutput {
  readonly entrypointPath: ".output/server/index.mjs";
  readonly sha256: string;
  readonly regularFile: true;
  readonly symlinkEscape: false;
  readonly outputDigest: string;
  readonly fileCount: number;
}

/** Snapshot-relative root of Eve's prepared sandbox templates. */
export const EVE_SANDBOX_CACHE_ROOT = ".eve/sandbox-cache" as const;

/**
 * Evidence for the sandbox templates `eve build` prepared inside the isolated
 * builder. Runtime sandboxes resolve their template at
 * `<appRoot>/.eve/sandbox-cache/<provider>/templates/<key>`, so this tree must
 * ship inside the runtime image or every `bash`/`read_file`/`write_file` call
 * fails with "Sandbox template ... is not provisioned". `null` when this Eve
 * build prepared no sandbox template.
 */
export interface EveSandboxCacheOutput {
  readonly present: true;
  readonly root: typeof EVE_SANDBOX_CACHE_ROOT;
  readonly outputDigest: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export interface EveProjectBuildCandidate {
  readonly generationId: string;
  readonly generationRoot: string;
  readonly snapshotRoot: string;
  readonly inputManifestPath: string;
  readonly packageManager: EvePackageManager;
  readonly packageManagerVersion: string;
  readonly installCommand: EveInstallCommand;
  readonly buildCommand: readonly ["./node_modules/.bin/eve", "build"];
  readonly eveExecutable: "node_modules/.bin/eve";
  readonly eveVersion: string;
  readonly packageJsonSha256: string;
  readonly lockfileSha256: string;
  readonly sourceDigest: string;
  readonly snapshotDigest: string;
  readonly generatedOutput: EveProjectOutput;
  readonly sandboxCache: EveSandboxCacheOutput | null;
  readonly runtimeConfigInputIdentity?: string;
  readonly runtimeVariableNames: readonly string[];
  /** The project selects Eve's DockerSandbox, on a target that allows it. */
  readonly dockerSandbox?: true;
}

export interface EveProjectToolchain {
  readonly nodeVersion: "24.17.0";
  readonly packageManager: EvePackageManager;
  readonly packageManagerVersion: string;
  readonly installCommand: EveInstallCommand;
  readonly buildCommand: readonly ["./node_modules/.bin/eve", "build"];
  readonly startCommand: readonly [
    "./node_modules/.bin/eve",
    "start",
    "--host",
    "0.0.0.0",
    "--port",
    "8080",
  ];
  readonly eveExecutable: "node_modules/.bin/eve";
  readonly eveVersion: string;
  readonly lockfileUnchanged: true;
  readonly nativeBuildPlatform: "linux/amd64";
}

export interface EveProjectImage {
  readonly dockerfilePath: string | null;
  readonly platform: "linux/amd64";
  readonly builderImage: string | null;
  readonly runtimeImage: string | null;
  readonly imageId: string | null;
  readonly imageReference: string | null;
  readonly imageDigest: string | null;
  readonly launchCommand: readonly [
    "./node_modules/.bin/eve",
    "start",
    "--host",
    "0.0.0.0",
    "--port",
    "8080",
  ];
  readonly workingDirectory: "/app";
  readonly hostEnvironment: {
    readonly HOST: "0.0.0.0";
    readonly NITRO_HOST: "0.0.0.0";
    readonly PORT: "8080";
    readonly NITRO_PORT: "8080";
    readonly NODE_ENV: "production";
  };
  readonly generatedOutput: EveProjectOutput | null;
}

export interface EveProjectSecretsEvidence {
  readonly runtimeVariableNames: readonly string[];
  readonly valuesRecorded: false;
  readonly excludedFromSnapshot: true;
  readonly excludedFromBuildEnvironment: true;
  readonly excludedFromDockerContext: true;
  readonly excludedFromImage: true;
  readonly excludedFromHistory: true;
  readonly excludedFromManifestsAndLogs: true;
  readonly redactionRegisteredBeforeChildren: boolean;
}

export interface EvePackagingCheck {
  readonly id: string;
  readonly status: "pass" | "blocked";
  readonly subject: string;
  readonly reason: string;
  readonly remediation: string | null;
}

export interface EveProjectPackagingResult {
  readonly schemaVersion: 1;
  readonly worker: "eve-packaging-worker";
  readonly operation: "local-package";
  readonly status: "ready" | "blocked" | "failed";
  readonly returnCode: EvePackagingCode | "EVE_PACKAGE_READY";
  readonly deployable: boolean;
  readonly project: {
    readonly requestedRoot: string;
    readonly canonicalRoot: string;
    readonly projectId: string;
    readonly packageJson: {
      readonly path: "package.json";
      readonly sha256: string;
    };
    readonly lockfile: {
      readonly path: "pnpm-lock.yaml" | "package-lock.json";
      readonly sha256: string;
    };
    readonly sourceDigest: string;
    readonly inputManifestPath: string;
  } | null;
  readonly candidate: EveProjectBuildCandidate | null;
  readonly snapshot: EveProjectSnapshot | null;
  readonly toolchain: EveProjectToolchain | null;
  readonly image: EveProjectImage | null;
  readonly secrets: EveProjectSecretsEvidence;
  readonly checks: readonly EvePackagingCheck[];
  readonly candidateImageId: string | null;
  readonly candidateImageRetainedLocally: boolean;
  readonly writtenPaths: readonly string[];
  readonly error: {
    readonly code: EvePackagingCode;
    readonly subject: string;
    readonly reason: string;
    readonly remediation: string;
  } | null;
}

export class EvePackagingError extends Error {
  readonly code: EvePackagingCode;
  readonly subject: string;
  readonly remediation: string;

  constructor(options: {
    readonly code: EvePackagingCode;
    readonly subject: string;
    readonly reason: string;
    readonly remediation: string;
  }) {
    super(options.reason);
    this.name = "EvePackagingError";
    this.code = options.code;
    this.subject = options.subject;
    this.remediation = options.remediation;
  }
}

// The Postgres World's `cbor-x` dependency declares `cbor-extract` as an
// optional native accelerator whose prebuilt binary cannot load in the
// runtime image. pnpm's CLI cannot exempt a single package from
// strict-dep-builds, so the Dockerfile passes
// `--config.strict-dep-builds=false` and then runs
// IGNORED_BUILDS_GUARD, which restores the strict failure for every ignored
// build script except cbor-extract. Eden never runs dependency build scripts
// either way, `--frozen-lockfile` stays honest, cbor-extract's .node binary is
// exempt from the ldd check, and the runtime stage sets
// CBOR_NATIVE_ACCELERATION_DISABLED.
const IGNORED_BUILDS_GUARD =
  `node -e 'const m=JSON.parse(require("fs").readFileSync("node_modules/.modules.yaml","utf8"));const b=(m.ignoredBuilds||[]).filter((p)=>!p.startsWith("cbor-extract@"));if(b.length){console.error("ERR_PNPM_IGNORED_BUILDS Ignored build scripts: "+b.join(", "));process.exit(1)}'`;

/** Parse an exact Eve semver, retaining the prerelease for release-specific features. */
export function parseEveRelease(version: unknown): readonly [number, number, number, string?] | null {
  const match = typeof version === "string"
    ? /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version)
    : null;
  return match === null
    ? null
    : match[4] === undefined
      ? [Number(match[1]), Number(match[2]), Number(match[3])]
      : [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
}

export const EVE_MINIMUM_VERSION = "0.91.0";

/**
 * The newest Eve the compatibility gate builds (`validation/eve-compat/latest`).
 * A newer Eve is accepted when Eden can read what it compiled, with a warning.
 */
export const EVE_LATEST_TESTED_VERSION = "1.28.0";

export function eveMeetsMinimumVersion(version: unknown): boolean {
  const release = parseEveRelease(version);
  if (release === null) return false;
  if (release[0] !== 0) return release[0] > 0;
  if (release[1] !== 91) return release[1] > 91;
  return release[2] > 0 || release[3] === undefined;
}

function unsupportedEveVersion(version: string): {
  code: "EVE_VERSION_UNSUPPORTED"; message: string; remediation: string;
} | undefined {
  if (eveMeetsMinimumVersion(version)) return undefined;
  return {
    code: "EVE_VERSION_UNSUPPORTED",
    message: `Eve ${version} is unsupported; Eden requires Eve >=${EVE_MINIMUM_VERSION}.`,
    remediation: "Upgrade Eve and its lockfile following docs/deploy.md, or use the frozen, unmaintained previous CLI: npx @moinulmoin/eden@0.11.5 deploy with the same --project, --env, --name, and .eden state.",
  };
}

export async function checkEveVersion(projectRoot: string): Promise<{
  code: "EVE_VERSION_UNSUPPORTED"; message: string; remediation: string;
} | undefined> {
  const object = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
  const json = async (path: string): Promise<Record<string, unknown>> => {
    try { return object(JSON.parse(await readFile(join(projectRoot, path), "utf8"))); }
    catch { return {}; }
  };
  const installed = await json("node_modules/eve/package.json");
  const lock = await json("package-lock.json");
  const pnpmLock = await readFile(join(projectRoot, "pnpm-lock.yaml"), "utf8").catch(() => "");
  const pnpmVersion = /^\s{6}eve:\s*\r?\n\s{8}specifier:[^\n]*\r?\n\s{8}version:\s*['"]?(\d+\.\d+\.\d+(?:-[^('"\s]+)?)/mu.exec(pnpmLock)?.[1];
  const locked = object(object(lock.packages)["node_modules/eve"]).version;
  const version = typeof installed.version === "string" ? installed.version
    : typeof locked === "string" ? locked : pnpmVersion;
  return typeof version === "string" ? unsupportedEveVersion(version) : undefined;
}

/**
 * Eve reads its sandbox module from either path, with any source extension.
 * When `agent/sandbox/` exists only the nested module counts.
 */
const EVE_SANDBOX_MODULE_PATHS = ["agent/sandbox", "agent/sandbox/sandbox"].flatMap((base) =>
  ["ts", "mts", "cts", "tsx", "js", "mjs", "cjs", "jsx"].map((extension) => `${base}.${extension}`));

function justBashRemediation(command: string, path: string): string {
  return `Run ${command} (production dependency), then create or replace ${path} with:\nimport { defineSandbox } from 'eve/sandbox';\nimport { JustBashSandbox } from 'eve/sandbox/just-bash';\nexport const environment = JustBashSandbox.environment();\nexport default defineSandbox(() => environment.open());\nCommit the module, package.json, and updated lockfile, then retry eden preflight. See docs/deploy.md. Do not set EVE_DEV.`;
}

/**
 * Early, source-level rejection of sandbox setups that cannot work in Eden's
 * isolated builder: a native provider or DefaultSandbox (no module, or one
 * that names it without JustBash). Anything it cannot recognize is left to
 * checkPreparedJustBashTemplate, which inspects what `eve build` produced.
 */
export async function checkEveSandboxProvider(
  projectRoot: string,
  allowDockerSandbox = false,
): Promise<EvePackagingError | undefined> {
  const source = async (path: string): Promise<string> =>
    readFile(join(projectRoot, path), "utf8").catch(() => "");
  const json = async (path: string): Promise<Record<string, unknown>> => {
    try {
      const value: unknown = JSON.parse(await source(path));
      return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  };
  const manifest = await json("package.json");
  const sandboxDirectory = (await lstat(join(projectRoot, "agent/sandbox")).catch(() => undefined))
    ?.isDirectory() === true;
  let path: string | undefined;
  for (const candidate of EVE_SANDBOX_MODULE_PATHS) {
    if ((await lstat(join(projectRoot, candidate)).catch(() => undefined))?.isFile() === true) {
      path = candidate;
      break;
    }
  }
  const module = path === undefined
    ? ""
    : withoutComments(await source(path));
  const shadowed = sandboxDirectory && path?.startsWith("agent/sandbox.") === true;
  const otherProvider = /@moinulmoin\/eden-sandbox-docker|\bEdenDockerSandbox\b/u.test(module) ? "EdenDockerSandbox"
    : /\b(DefaultSandbox|DockerSandbox|VercelSandbox|VmSandbox|VMSandbox)\b/u.exec(module)?.[1];
  const justBash = /import\s*\{[^}]*?\bJustBashSandbox(?:\s+as\s+(\w+))?\s*(?:,|\})[^;]*?from\s*["']eve\/sandbox\/just-bash["']/u
    .exec(module);
  const binding = justBash?.[1] ?? "JustBashSandbox";
  const explicit = justBash !== null &&
    new RegExp(`\\b${binding}\\s*\\.\\s*environment\\s*\\(`, "u").test(module);
  if (allowDockerSandbox && await selectsDockerSandbox(projectRoot)) return dockerSandboxExtras(projectRoot);
  const native = otherProvider !== undefined && otherProvider !== "DefaultSandbox";
  const usesDefault = path === undefined || (otherProvider === "DefaultSandbox" && !explicit);
  if (!native && !shadowed && !usesDefault) return undefined;
  const target = shadowed || (path === undefined && sandboxDirectory)
    ? "agent/sandbox/sandbox.ts"
    : path ?? "agent/sandbox.ts";
  const command = typeof manifest.packageManager === "string" &&
      manifest.packageManager.startsWith("pnpm@")
    ? "pnpm add just-bash"
    : "npm install just-bash";
  return new EvePackagingError({
    code: "EVE_SANDBOX_PROVIDER",
    subject: target,
    reason: shadowed
      ? `${String(path)} sits beside the agent/sandbox/ directory, where Eve reads only agent/sandbox/sandbox.ts.`
      : otherProvider === "DockerSandbox"
      ? `${target} selects DockerSandbox, which Eden runs only on --target docker with --allow-docker-socket.`
      : native
      ? `${target} selects ${otherProvider}, which Eden does not support; use explicit JustBash instead.`
      : path === undefined
        ? "The project has no sandbox module, so it uses DefaultSandbox, which has no provider in Eden's isolated builder."
        : `${target} selects DefaultSandbox, which has no provider in Eden's isolated builder.`,
    remediation: shadowed
      ? `Move ${String(path)} to agent/sandbox/sandbox.ts (delete it instead if agent/sandbox/sandbox.ts already exists), then retry eden preflight.`
      : otherProvider === "DockerSandbox"
      ? `Deploy with --target docker --allow-docker-socket, or use JustBash. ${justBashRemediation(command, target)}`
      : justBashRemediation(command, target),
  });
}

/** Whether the root sandbox module selects Eve's DockerSandbox. */
export async function selectsDockerSandbox(projectRoot: string): Promise<boolean> {
  const nested = (await lstat(join(projectRoot, "agent/sandbox")).catch(() => undefined))?.isDirectory() === true;
  for (const path of EVE_SANDBOX_MODULE_PATHS) {
    if (nested !== path.startsWith("agent/sandbox/")) continue;
    const module = await readFile(join(projectRoot, path), "utf8").catch(() => undefined);
    if (module !== undefined) return /\bDockerSandbox\s*\.\s*(?:environment|image|dockerfile)\s*\(/u.test(withoutComments(module));
  }
  return false;
}

const withoutComments = (module: string) => module.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");

/** A DockerSandbox runs from Eve's stock image with seeds only: no Dockerfile, own image or preparation. */
async function dockerSandboxExtras(projectRoot: string): Promise<EvePackagingError | undefined> {
  const files = await readdir(join(projectRoot, "agent"), { recursive: true }).catch(() => []);
  for (const file of files.map((entry) => `agent/${entry.split("\\").join("/")}`)) {
    const extra = /(?:^|\/)sandbox\/Dockerfile$/u.test(file) ||
      (/(?:^|\/)sandbox(?:\/sandbox)?\.[cm]?[jt]s$/u.test(file) &&
        /DockerSandbox\s*\.\s*(?:image|dockerfile)\b|\b(?:image|env|prepare|pullPolicy)\b\s*[:(,}]/u
          .test(withoutComments(await readFile(join(projectRoot, file), "utf8").catch(() => ""))));
    if (!extra) continue;
    return new EvePackagingError({
      code: "EVE_SANDBOX_PROVIDER",
      subject: file,
      reason: `${file} gives DockerSandbox a Dockerfile, its own image, env or a prepare step, which Eden does not support yet.`,
      remediation: "Use DockerSandbox.environment() with only idleTimeoutMs, remove the sandbox Dockerfile, and keep files the sandbox needs in the sandbox workspace seeds.",
    });
  }
  return undefined;
}

/**
 * Ground truth after `eve build`: an agent whose sandbox resolved to no
 * provider prepares no template and would fail to open
 * its sandbox on Cloudflare, however its sandbox module is written.
 */
/** After `eve build`: every agent's sandbox is the stock DockerSandbox, on an Eve whose preparation Eden can run. */
async function checkPreparedDockerTemplate(
  snapshotRoot: string,
  version: string,
): Promise<EvePackagingError | undefined> {
  const subject = ".output/.eve/compile/sandbox-prepared-artifacts.json";
  const manifest = await readFile(join(snapshotRoot, subject), "utf8").then(
    (text) => JSON.parse(text) as { entries: { providerName: string }[] },
  ).catch(() => undefined);
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if ((major > 1 || (major === 1 && minor >= 27)) && manifest !== undefined &&
    manifest.entries.every((entry) => entry.providerName === "docker")) return undefined;
  return new EvePackagingError({
    code: "EVE_SANDBOX_PROVIDER",
    subject,
    reason: `Eden runs DockerSandbox only on Eve 1.27.0 and later with every agent on DockerSandbox; this is Eve ${version}.`,
    remediation: "Upgrade Eve to 1.27.0 or later, give every agent and subagent the same stock DockerSandbox, or use JustBash.",
  });
}

async function checkPreparedJustBashTemplate(
  snapshotRoot: string,
  version: string,
): Promise<EvePackagingError | undefined> {
  const templatesPath = `${EVE_SANDBOX_CACHE_ROOT}/just-bash/templates`;
  const templates = await readdir(join(snapshotRoot, templatesPath)).catch(() => []);
  if (templates.length > 0) return undefined;
  return new EvePackagingError({
    code: "EVE_SANDBOX_PROVIDER",
    subject: templatesPath,
    reason: `Eve ${version} built no just-bash sandbox template, so the agent's sandbox would fail to open on Cloudflare; its sandbox module does not resolve to JustBash.`,
    remediation: justBashRemediation("npm install just-bash (or pnpm add just-bash)", "agent/sandbox.ts (agent/sandbox/sandbox.ts when agent/sandbox/ exists)"),
  });
}

const INSTALL_COMMAND = [
  "corepack",
  "pnpm",
  "install",
  "--frozen-lockfile",
] as const;
const PNPM_INSTALL_SCRIPTS = new Set([
  "preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare",
  "pnpm:devPreinstall",
]);
const NPM_INSTALL_COMMAND = ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"] as const;
// Install this exact isolated manager without consulting project npm configuration.
const NPM_VERSION = "11.13.0";
const BUILD_COMMAND = ["./node_modules/.bin/eve", "build"] as const;
const EVE_ENTRYPOINT = ".output/server/index.mjs" as const;
const EVE_EXCLUDED_DIRECTORY_NAMES = new Set([
  ".eden",
  ".eve",
  ".git",
  ".hg",
  ".next",
  ".nuxt",
  ".pnpm-store",
  ".cache",
  ".npm",
  ".yarn",
  ".output",
  ".turbo",
  ".wrangler",
  "coverage",
  "node_modules",
]);
const EVE_EXCLUDED_FILE_NAMES = new Set([
  ".DS_Store",
  ".npmrc",
  ".pnpmrc",
  ".pypirc",
  ".bunfig.toml",
  "bunfig.toml",
  ".yarnrc",
  ".yarnrc.yml",
  ".dev.vars",
  ".netrc",
  ".git-credentials",
  "id_rsa",
  "id_ecdsa",
  "id_ed25519",
  "id_dsa",
  "id_ecdsa_sk",
  "id_ed25519_sk",
  "id_xmss",
  "secrets.json",
  "credentials.json",
  "service-account.json",
]);
const EVE_COMPETING_LOCKFILES = new Set([
  "bun.lock",
  "bun.lockb",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
]);

interface CapturedFile extends EveProjectFile {
  readonly bytes: Buffer;
}

interface CapturedInputs {
  readonly files: readonly CapturedFile[];
  readonly excludedRelativePaths: readonly string[];
  readonly sourceDigest: string;
}

interface ProjectContract {
  readonly projectId: string;
  readonly packageManager: EvePackageManager;
  readonly lockfilePath: "pnpm-lock.yaml" | "package-lock.json";
  readonly installCommand: EveInstallCommand;
  readonly packageManagerVersion: string;
  readonly packageJsonSha256: string;
  readonly lockfileSha256: string;
  readonly lockfileBytes: Buffer;
}

interface StableFile {
  readonly bytes: Buffer;
  readonly mode: number;
  readonly sha256: string;
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function jsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

export function isWithin(root: string, candidate: string): boolean {
  const normalizedRoot = root.endsWith("/") ? root.slice(0, -1) : root;
  return candidate === normalizedRoot ||
    candidate.startsWith(`${normalizedRoot}/`);
}

async function isContainedDirectory(root: string, directory: string): Promise<boolean> {
  const details = await lstat(directory).catch(() => undefined);
  const canonical = await realpath(directory).catch(() => undefined);
  return details !== undefined && details.isDirectory() && !details.isSymbolicLink() &&
    canonical !== undefined && isWithin(root, resolve(canonical));
}

export function safeRelativePath(root: string, candidate: string): string {
  return relative(root, candidate).split("\\").join("/");
}

export const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const NODE_IMAGE_PATTERN = /^node:24\.17\.0(?:-[a-z0-9][a-z0-9._-]*)?$/u;

export function imageReference(
  nodeImage: EveNodeImage,
  reason: string,
  remediation: string,
): string {
  if (!NODE_IMAGE_PATTERN.test(nodeImage.reference) ||
      !IMAGE_ID_PATTERN.test(nodeImage.digest)) {
    throw new EvePackagingError({
      code: "DOCKER_PLATFORM_BLOCKED",
      subject: "node-24-image",
      reason,
      remediation,
    });
  }
  return `${nodeImage.reference}@${nodeImage.digest}`;
}

function safeDockerEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    DOCKER_HOST: process.env.DOCKER_HOST,
    DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
  };
}

export function pinnedEveDockerEnvironment(): NodeJS.ProcessEnv {
  const { PATH, HOME, TMPDIR, LANG, LC_ALL, DOCKER_CONFIG } = process.env;
  return { PATH, HOME, TMPDIR, LANG, LC_ALL, DOCKER_CONFIG };
}

const DOCKER_PROXY_NAMES = ["HTTP", "HTTPS", "FTP", "NO", "ALL"].flatMap((scheme) => {
  const name = `${scheme}_PROXY`;
  return [name, name.toLowerCase()];
});
export const eveDockerProxyOptOut = DOCKER_PROXY_NAMES.flatMap((name) => ["--env", name]);

export function eveDockerHostArgs(socket: string): readonly string[] {
  if (!socket.startsWith("unix:///") || socket.length <= "unix:///".length ||
      ["\0", "\r", "\n", "?", "#"].some((character) => socket.includes(character))) {
    throw new EvePackagingError({
      code: "DOCKER_PLATFORM_BLOCKED",
      subject: "Docker socket",
      reason: "The selected Docker engine is not a local Unix socket.",
      remediation: "Select a local Docker engine and rerun preflight.",
    });
  }
  return ["--host", socket];
}

function isAllowedSystemAlias(path: string): boolean {
  const normalized = resolve(path);
  return normalized === "/var" || normalized === "/tmp";
}

function isEnvironmentFile(name: string): boolean {
  const normalizedName = name.toLowerCase();
  return normalizedName.startsWith(".env") || normalizedName.endsWith(".env");
}

function isCredentialPath(relativePath: string, regularFile: boolean): boolean {
  const parts = relativePath.split("/");
  const originalName = parts[parts.length - 1];
  if (originalName === undefined) return false;
  const name = originalName.toLowerCase();
  const awsDirectory = parts[parts.length - 2]?.toLowerCase() === ".aws";
  return (
    EVE_EXCLUDED_FILE_NAMES.has(originalName) ||
    EVE_EXCLUDED_FILE_NAMES.has(name) ||
    name.startsWith(".dev.vars.") ||
    name.endsWith(".pem") || name.endsWith(".key") ||
    name.endsWith(".p12") || name.endsWith(".pfx") ||
    name.endsWith(".tfvars") ||
    (awsDirectory && (
      name === "credentials" ||
      // A regular file named config is credential-shaped; a directory there
      // holds application files that ship with their names intact.
      (name === "config" && regularFile)
    ))
  );
}

function isPathExcluded(
  relativePath: string,
  runtimeEnvRelativePath: string | undefined,
  regularFile = true,
): { readonly excluded: boolean; readonly category: string | undefined } {
  const parts = relativePath.split("/");
  const name = parts[parts.length - 1];
  const excludedDirectory = parts.find((part) =>
    EVE_EXCLUDED_DIRECTORY_NAMES.has(part)
  );
  if (excludedDirectory !== undefined) {
    return {
      excluded: true,
      category: excludedDirectory === ".eden" ||
          excludedDirectory === ".eve" || excludedDirectory === ".git"
        ? "generated-state"
        : excludedDirectory === "node_modules"
        ? "node_modules"
        : "build-cache",
    };
  }
  if (runtimeEnvRelativePath !== undefined && relativePath === runtimeEnvRelativePath) {
    return { excluded: true, category: "runtime-env" };
  }
  if (name !== undefined && isEnvironmentFile(name)) {
    return { excluded: true, category: "runtime-env" };
  }
  if (isCredentialPath(relativePath, regularFile)) {
    return { excluded: true, category: "credentials" };
  }
  if (
    name !== undefined &&
    (name.endsWith(".swp") || name.endsWith(".swo") || name.endsWith(".tmp"))
  ) {
    return { excluded: true, category: "temporary-state" };
  }
  return { excluded: false, category: undefined };
}

interface CaptureProtection {
  readonly envFile?: { readonly dev: bigint; readonly ino: bigint };
  readonly credentials?: readonly {
    readonly source: string;
    readonly dev: bigint;
    readonly ino: bigint;
    readonly canonicalPath: string;
  }[];
}

async function readStableFile(
  path: string,
  containmentRoot?: string,
  protection?: CaptureProtection,
): Promise<StableFile> {
  const canonicalRoot = containmentRoot === undefined
    ? undefined
    : await realpath(containmentRoot).catch(() => undefined);
  const parentBefore = containmentRoot === undefined
    ? undefined
    : await realpath(dirname(path)).catch(() => undefined);
  if (
    containmentRoot !== undefined &&
    (canonicalRoot === undefined ||
      parentBefore === undefined ||
      !isWithin(canonicalRoot, resolve(parentBefore)))
  ) {
    throw new EvePackagingError({
      code: "SOURCE_RACE",
      subject: safeRelativePath(containmentRoot ?? dirname(path), path),
      reason: "The observed file parent escaped its Eden-owned containment root.",
      remediation: "Retry only after the selected source tree is quiescent.",
    });
  }
  const before = await lstat(path, { bigint: true }).catch(() => undefined);
  if (
    before === undefined ||
    !before.isFile() ||
    before.isSymbolicLink()
  ) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: safeRelativePath(dirname(path), path),
      reason: "The Eve build input is missing, symlinked, or not a regular file.",
      remediation: "Replace the input with a readable regular file inside the selected project root.",
    });
  }
  const readOpenedFile = async (): Promise<Buffer | undefined> => {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) return undefined;
      if (protection?.envFile !== undefined &&
        BigInt(opened.dev) === protection.envFile.dev && BigInt(opened.ino) === protection.envFile.ino) {
        throw new EvePackagingError({
          code: "EVE_ENV_FILE_SOURCE_ALIAS",
          subject: "runtime configuration",
          reason: "A project source file is the same file as the explicit --env-file.",
          remediation: "Move the env file out of the project, or remove hard links to it from the project source, then rerun the same command.",
        });
      }
      const canonicalCandidate = parentBefore === undefined ? undefined : join(parentBefore, basename(path));
      for (const file of protection?.credentials ?? []) {
        if ((file.ino !== 0n && BigInt(opened.dev) === file.dev && BigInt(opened.ino) === file.ino) ||
            canonicalCandidate === file.canonicalPath) {
          throw new EvePackagingError({
            code: "EVE_AWS_CREDENTIALS_IN_PROJECT",
            subject: safeRelativePath(containmentRoot ?? dirname(path), path),
            reason: `A project source file is the same file as ${file.source}, which the AWS SDK reads for credentials, and the project is copied into the image.`,
            remediation: "Move the named AWS credential, config, web-identity or token-cache file out of the project, point the named variable or profile setting at its new path, then rerun the same command.",
          });
        }
      }
      if (
        opened.dev !== before.dev ||
        opened.ino !== before.ino ||
        opened.size !== before.size ||
        opened.mode !== before.mode
      ) return undefined;
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  };
  const bytes = await readOpenedFile().catch((error: unknown) => {
    if (
      typeof error === "object" && error !== null && "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")
    ) return undefined;
    throw error;
  });
  const secondRead = bytes === undefined ? undefined : await readOpenedFile().catch((error: unknown) => {
    if (error instanceof EvePackagingError) throw error;
    return undefined;
  });
  const after = await lstat(path, { bigint: true }).catch(() => undefined);
  const parentAfter = containmentRoot === undefined
    ? undefined
    : await realpath(dirname(path)).catch(() => undefined);
  if (
    bytes === undefined ||
    secondRead === undefined ||
    !bytes.equals(secondRead) ||
    after === undefined ||
    !after.isFile() ||
    after.isSymbolicLink() ||
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.size !== before.size ||
    after.mode !== before.mode ||
    (containmentRoot !== undefined && parentAfter !== parentBefore)
  ) {
    throw new EvePackagingError({
      code: "SOURCE_RACE",
      subject: basename(path),
      reason: "An Eve build input changed while it was being observed.",
      remediation: "Retry only after the selected project and its lockfile are quiescent.",
    });
  }
  return {
    bytes,
    mode: Number(before.mode & 0o777n),
    sha256: sha256(bytes),
  };
}

async function captureInputs(
  root: string,
  runtimeConfig: EveRuntimeConfigExclusion | undefined,
  artifactRoot: string,
  runtimeInputIdentity = runtimeConfig?.inputIdentity,
  requestedRoot = root,
): Promise<CapturedInputs> {
  const runtimeEnvRelativePath = (() => {
    if (runtimeConfig?.envFilePath === undefined) return undefined;
    const candidate = resolve(runtimeConfig.envFilePath);
    if (isWithin(root, candidate)) return safeRelativePath(root, candidate);
    if (isWithin(resolve(requestedRoot), candidate)) {
      return safeRelativePath(resolve(requestedRoot), candidate);
    }
    return undefined;
  })();
  const envFileIdentity = runtimeConfig?.envFileIdentity;
  const envInode = BigInt(envFileIdentity?.ino ?? 0n);
  const credentialFiles = runtimeConfig?.credentialFiles ?? [];
  const protection: CaptureProtection = {
    ...(envFileIdentity !== undefined && envInode !== 0n
      ? { envFile: { dev: BigInt(envFileIdentity.dev), ino: envInode } }
      : {}),
    ...(credentialFiles.length === 0 ? {} : {
      credentials: credentialFiles.map((file) => ({
        source: file.source,
        dev: BigInt(file.dev),
        ino: BigInt(file.ino),
        canonicalPath: file.canonicalPath,
      })),
    }),
  };
  const files: CapturedFile[] = [];
  const excludedRelativePaths: string[] = [];

  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    if (!await isContainedDirectory(root, directory)) {
      throw new EvePackagingError({
        code: "SOURCE_RACE",
        subject: relativeDirectory || ".",
        reason: "The selected Eve source directory was replaced or escaped while it was being observed.",
        remediation: "Retry only after the selected project tree is quiescent.",
      });
    }
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = relativeDirectory.length === 0
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      const candidate = join(directory, entry.name);
      const absoluteCandidate = resolve(candidate);
      if (isWithin(artifactRoot, absoluteCandidate)) {
        excludedRelativePaths.push(relativePath);
        continue;
      }
      const exclusion = isPathExcluded(relativePath, runtimeEnvRelativePath, entry.isFile());
      if (exclusion.excluded) {
        excludedRelativePaths.push(relativePath);
        continue;
      }
      if (entry.isSymbolicLink()) {
        throw new EvePackagingError({
          code: relativePath === "pnpm-lock.yaml"
            ? "DEPENDENCY_AMBIGUITY"
            : "ROOT_INVALID",
          subject: relativePath,
          reason: relativePath === "pnpm-lock.yaml"
            ? "The root pnpm-lock.yaml must be a regular file, not a symbolic link."
            : "Eve build inputs may not contain symbolic links.",
          remediation: relativePath === "pnpm-lock.yaml"
            ? "Copy the matching lockfile into the selected project root and retry."
            : "Copy the file into the selected project root and retry.",
        });
      }
      if (entry.isDirectory()) {
        await visit(candidate, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        throw new EvePackagingError({
          code: "ROOT_INVALID",
          subject: relativePath,
          reason: "Eve build inputs may not contain devices, sockets, FIFOs, or other special files.",
          remediation: "Remove the special file from the selected project inputs and retry.",
        });
      }
      let stable: StableFile;
      try {
        stable = await readStableFile(candidate, root, protection);
      } catch (error: unknown) {
        if (
          relativePath === "pnpm-lock.yaml" &&
          error instanceof EvePackagingError &&
          error.code === "ROOT_INVALID"
        ) {
          throw new EvePackagingError({
            code: "DEPENDENCY_AMBIGUITY",
            subject: relativePath,
            reason: "The root pnpm-lock.yaml is unreadable or changed while it was observed.",
            remediation: "Provide one readable regular lockfile generated by the declared exact pnpm version.",
          });
        }
        throw error;
      }
      files.push({
        relativePath,
        sha256: stable.sha256,
        byteLength: stable.bytes.byteLength,
        mode: stable.mode,
        bytes: stable.bytes,
      });
    }
  };

  await visit(root, "");
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  excludedRelativePaths.sort();
  const sourceDigest = sha256(jsonBytes({
    files: files.map((file) => ({
      relativePath: file.relativePath,
      sha256: file.sha256,
      byteLength: file.byteLength,
      mode: file.mode,
    })),
    runtimeConfigInputIdentity: runtimeInputIdentity,
  }));
  return {
    files,
    excludedRelativePaths,
    sourceDigest,
  };
}

function sourceInputsEqual(
  left: CapturedInputs,
  right: CapturedInputs,
): boolean {
  if (left.sourceDigest !== right.sourceDigest) return false;
  if (left.files.length !== right.files.length) return false;
  return left.files.every((file, index) => {
    const other = right.files[index];
    return other !== undefined &&
      file.relativePath === other.relativePath &&
      file.sha256 === other.sha256 &&
      file.byteLength === other.byteLength &&
      file.mode === other.mode;
  });
}

function parsePnpmVersion(packageManager: unknown): string {
  if (typeof packageManager !== "string") {
    throw new EvePackagingError({
      code: "UNSUPPORTED_TOOLCHAIN",
      subject: "package.json.packageManager",
      reason: "The Eve MVP requires packageManager to pin an exact pnpm version.",
      remediation: 'Set package.json.packageManager to an exact value such as "pnpm@11.21.0".',
    });
  }
  const match = /^pnpm@((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$/u.exec(
    packageManager,
  );
  if (match === null) {
    throw new EvePackagingError({
      code: "UNSUPPORTED_TOOLCHAIN",
      subject: "package.json.packageManager",
      reason: "The Eve MVP supports only an exact pnpm@<major>.<minor>.<patch> pin.",
      remediation: 'Replace ranges, tags, and other package managers with an exact pnpm pin.',
    });
  }
  return match[1] as string;
}

function lockfileMajor(lockfile: Buffer): number | undefined {
  const text = lockfile.toString("utf8");
  const match = /^\s*lockfileVersion:\s*['"]?([0-9]+)(?:\.[0-9]+)?['"]?\s*$/mu.exec(text);
  return match === null ? undefined : Number(match[1]);
}

function lockfileMatchesPnpm(version: string, lockfile: Buffer): boolean {
  const [majorText] = version.split(".");
  const pnpmMajor = Number(majorText);
  const declaredLockfileMajor = lockfileMajor(lockfile);
  if (declaredLockfileMajor === undefined) return false;
  if (pnpmMajor >= 9) return declaredLockfileMajor === 9;
  if (pnpmMajor >= 7) return declaredLockfileMajor === 6;
  return declaredLockfileMajor === 5;
}

function packageJsonObject(bytes: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "package.json",
      reason: "The selected package.json is not valid JSON.",
      remediation: "Fix package.json and retry with the same explicit project root.",
    });
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed)
  ) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "package.json",
      reason: "The selected package.json must contain a JSON object.",
      remediation: "Provide a regular Eve project manifest with a non-empty name.",
    });
  }
  return parsed as Record<string, unknown>;
}

function validateProjectContract(inputs: CapturedInputs): ProjectContract {
  const packageFile = inputs.files.find((file) => file.relativePath === "package.json");
  if (packageFile === undefined) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "package.json",
      reason: "The selected Eve project root must contain a regular package.json.",
      remediation: "Select the actual Eve application root instead of an ancestor or nested directory.",
    });
  }
  const packageValue = packageJsonObject(packageFile.bytes);
  const projectId = packageValue.name;
  if (typeof projectId !== "string" || projectId.trim().length === 0) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "package.json.name",
      reason: "The selected package.json must define a non-empty project identity.",
      remediation: "Add a non-empty package.json name and retry.",
    });
  }
  const npmLock = inputs.files.find((file) => file.relativePath === "package-lock.json");
  const packageManager = npmLock === undefined ? "pnpm" : "npm";
  const lockfilePath = packageManager === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
  const npmPin = typeof packageValue.packageManager === "string"
    ? /^npm@((?:[7-9]|[1-9][0-9]+)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$/u.exec(packageValue.packageManager)?.[1]
    : undefined;
  const packageManagerVersion = packageManager === "pnpm"
    ? parsePnpmVersion(packageValue.packageManager)
    : npmPin ?? NPM_VERSION;
  const lockFiles = inputs.files.filter((file) =>
    file.relativePath === lockfilePath || file.relativePath.endsWith(`/${lockfilePath}`)
  );
  if (lockFiles.length !== 1 || lockFiles[0]?.relativePath !== lockfilePath) {
    throw new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: lockfilePath,
      reason: "The selected Eve root must contain exactly one regular root lockfile.",
      remediation: "Remove competing or nested lockfiles and retry with the matching root lockfile.",
    });
  }
  const competing = inputs.files.find((file) =>
    EVE_COMPETING_LOCKFILES.has(basename(file.relativePath)) && file.relativePath !== lockfilePath
  );
  if (competing !== undefined) {
    throw new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: competing.relativePath,
      reason: "A competing package-manager lockfile was found at the selected Eve root.",
      remediation: "Keep only one supported package manager and its matching root lockfile.",
    });
  }
  if (packageManager === "npm" && packageValue.packageManager !== undefined &&
      npmPin === undefined) {
    throw new EvePackagingError({
      code: "UNSUPPORTED_TOOLCHAIN",
      subject: "package.json.packageManager",
      reason: "npm projects may omit packageManager or declare an exact npm version (major 7 or newer).",
      remediation: `Remove the optional packageManager field to use npm@${NPM_VERSION}, or declare an exact npm@<major>.<minor>.<patch> pin.`,
    });
  }
  const lockfile = lockFiles[0];
  let npmLockValid = false;
  if (packageManager === "npm" && lockfile !== undefined) {
    try {
      const parsed = JSON.parse(lockfile.bytes.toString("utf8"));
      npmLockValid = (parsed.lockfileVersion === 2 || parsed.lockfileVersion === 3) &&
        parsed.packages !== null && typeof parsed.packages === "object" &&
        !Array.isArray(parsed.packages) && parsed.packages[""] !== undefined;
      for (const entry of Object.values(parsed.packages ?? {})) {
        const dependency = entry as { resolved?: unknown };
        if (typeof dependency.resolved === "string" &&
            !dependency.resolved.startsWith("https://registry.npmjs.org/")) npmLockValid = false;
      }
    } catch { npmLockValid = false; }
  }
  if (lockfile === undefined || (packageManager === "pnpm"
      ? !lockfileMatchesPnpm(packageManagerVersion, lockfile.bytes)
      : !npmLockValid)) {
    throw new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: lockfilePath,
      reason: "The root lockfile is malformed or incompatible with the selected package manager or public registry.",
      remediation: "Regenerate the root lockfile with the selected manager and public npm registry; private registries and project .npmrc configuration are not supported.",
    });
  }
  return {
    projectId,
    packageManager,
    lockfilePath,
    installCommand: packageManager === "npm" ? NPM_INSTALL_COMMAND : INSTALL_COMMAND,
    packageManagerVersion,
    packageJsonSha256: packageFile.sha256,
    lockfileSha256: lockfile.sha256,
    lockfileBytes: lockfile.bytes,
  };
}

async function assertCanonicalRoot(projectRoot: string): Promise<{
  readonly requestedRoot: string;
  readonly canonicalRoot: string;
}> {
  if (typeof projectRoot !== "string" || projectRoot.length === 0) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "project",
      reason: "The Eve project root must be an explicit non-empty path.",
      remediation: "Pass the canonical application directory explicitly.",
    });
  }
  const requestedRoot = isAbsolute(projectRoot)
    ? resolve(projectRoot)
    : resolve(process.cwd(), projectRoot);
  const details = await lstat(requestedRoot).catch(() => undefined);
  if (
    details === undefined ||
    !details.isDirectory() ||
    details.isSymbolicLink()
  ) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "project",
      reason: "The selected Eve project root must be an existing canonical directory.",
      remediation: "Pass the actual readable application directory, not a file, symlink, ancestor, or missing path.",
    });
  }
  const canonicalRoot = await realpath(requestedRoot).catch(() => undefined);
  if (canonicalRoot === undefined) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "project",
      reason: "The selected Eve project root is not canonical.",
      remediation: "Resolve the path and pass the real directory explicitly.",
    });
  }
  await readdir(canonicalRoot).catch(() => {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "project",
      reason: "The selected Eve project root is not readable.",
      remediation: "Grant read access to the explicit project root and retry.",
    });
  });
  return { requestedRoot, canonicalRoot };
}

async function assertRequiredRootInputs(root: string): Promise<void> {
  const packageDetails = await lstat(join(root, "package.json")).catch(() => undefined);
  if (
    packageDetails === undefined ||
    !packageDetails.isFile() ||
    packageDetails.isSymbolicLink()
  ) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "package.json",
      reason: "The selected Eve root must contain a regular package.json before any build input is walked.",
      remediation: "Select the actual Eve application root instead of an ancestor or nested directory.",
    });
  }
}

async function prepareOutputParentChain(
  path: string,
): Promise<string> {
  const absolute = resolve(path);
  const parts = absolute.split("/").filter(Boolean);
  let current = absolute.startsWith("/") ? "/" : "";
  let missingStart = parts.length;
  for (const [index, part] of parts.entries()) {
    const candidate = current === "/" ? `/${part}` : join(current, part);
    const details = await lstat(candidate).catch(() => undefined);
    if (details === undefined) {
      missingStart = index;
      break;
    }
    if (details.isSymbolicLink()) {
      if (!isAllowedSystemAlias(candidate)) {
        throw new EvePackagingError({
          code: "ROOT_INVALID",
          subject: path,
          reason: "The Eden-owned artifact parent contains an unsafe symbolic link.",
          remediation: "Use a regular artifact directory and retry.",
        });
      }
      current = candidate;
      continue;
    }
    if (!details.isDirectory()) {
      throw new EvePackagingError({
        code: "ROOT_INVALID",
        subject: path,
        reason: "The Eden-owned artifact parent is not a directory.",
        remediation: "Choose a writable regular artifact parent and retry.",
      });
    }
    current = candidate;
  }
  const canonicalBase = await realpath(current).catch(() => undefined);
  if (canonicalBase === undefined) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: path,
      reason: "The Eden-owned artifact parent could not be resolved safely.",
      remediation: "Choose a writable artifact parent and retry.",
    });
  }
  if (missingStart === parts.length) return canonicalBase;
  let created = canonicalBase;
  for (const part of parts.slice(missingStart)) {
    created = join(created, part);
    await mkdir(created);
    const details = await lstat(created).catch(() => undefined);
    const canonicalCreated = await realpath(created).catch(() => undefined);
    if (
      details === undefined ||
      !details.isDirectory() ||
      details.isSymbolicLink() ||
      canonicalCreated !== created
    ) {
      throw new EvePackagingError({
        code: "ROOT_INVALID",
        subject: path,
        reason: "The Eden-owned artifact parent could not be created as regular directories.",
        remediation: "Choose a writable artifact parent and retry.",
      });
    }
  }
  return created;
}

async function createGenerationRoot(
  artifactRoot: string,
  projectRoot: string,
): Promise<string> {
  const generationRoot = resolve(artifactRoot);
  if (generationRoot === projectRoot) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "artifactRoot",
      reason: "Generated Eve artifacts may not overwrite the selected project root.",
      remediation: "Use a new Eden-owned generation directory outside authored source.",
    });
  }
  if (isWithin(projectRoot, generationRoot)) {
    const first = safeRelativePath(projectRoot, generationRoot).split("/")[0];
    if (first !== ".eden") {
      throw new EvePackagingError({
        code: "ROOT_INVALID",
        subject: "artifactRoot",
        reason: "Generated Eve artifacts may only be nested under the project-local .eden directory.",
        remediation: "Use .eden/eve-deploy/generations/<new-id> or an external Eden-owned directory.",
      });
    }
  }
  const parent = dirname(generationRoot);
  const canonicalParent = await prepareOutputParentChain(parent);
  const canonicalGenerationRoot = join(canonicalParent, basename(generationRoot));
  if (isWithin(projectRoot, canonicalGenerationRoot)) {
    const first = safeRelativePath(projectRoot, canonicalGenerationRoot).split("/")[0];
    if (first !== ".eden") {
      throw new EvePackagingError({
        code: "ROOT_INVALID",
        subject: "artifactRoot",
        reason: "The resolved Eden artifact path would overwrite authored project files.",
        remediation: "Use a generation directory under .eden or outside the canonical project root.",
      });
    }
  }
  const existing = await lstat(canonicalGenerationRoot).catch(() => undefined);
  if (existing !== undefined) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "artifactRoot",
      reason: "The requested Eve generation directory already exists.",
      remediation: "Create a new generation directory and preserve the prior generation.",
    });
  }
  const parentBeforeCreate = await realpath(canonicalParent).catch(() => undefined);
  if (parentBeforeCreate !== canonicalParent) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "artifactRoot",
      reason: "The Eden-owned artifact parent changed before generation creation.",
      remediation: "Use a stable regular artifact parent and retry.",
    });
  }
  await mkdir(canonicalGenerationRoot);
  const parentAfterCreate = await realpath(canonicalParent).catch(() => undefined);
  if (parentAfterCreate !== canonicalParent) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "artifactRoot",
      reason: "The Eden-owned artifact parent changed during generation creation.",
      remediation: "Use a stable regular artifact parent and retry.",
    });
  }
  const created = await lstat(canonicalGenerationRoot).catch(() => undefined);
  if (
    created === undefined ||
    !created.isDirectory() ||
    created.isSymbolicLink()
  ) {
    throw new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "artifactRoot",
      reason: "The Eden-owned generation directory could not be created safely.",
      remediation: "Choose a writable regular directory and retry.",
    });
  }
  return canonicalGenerationRoot;
}

async function ensureSnapshotDirectory(
  snapshotRoot: string,
  directory: string,
): Promise<void> {
  const relativeDirectory = safeRelativePath(snapshotRoot, resolve(directory));
  if (
    relativeDirectory === ".." ||
    relativeDirectory.startsWith("../") ||
    relativeDirectory.includes("/../")
  ) {
    throw new EvePackagingError({
      code: "SOURCE_RACE",
      subject: relativeDirectory,
      reason: "The immutable Eve snapshot directory escaped its Eden-owned root.",
      remediation: "Discard the mixed-generation candidate and retry from a clean snapshot.",
    });
  }
  const rootDetails = await lstat(snapshotRoot).catch(() => undefined);
  const rootCanonical = await realpath(snapshotRoot).catch(() => undefined);
  if (
    rootDetails === undefined ||
    !rootDetails.isDirectory() ||
    rootDetails.isSymbolicLink() ||
    rootCanonical === undefined ||
    !isWithin(snapshotRoot, resolve(rootCanonical))
  ) {
    throw new EvePackagingError({
      code: "SOURCE_RACE",
      subject: ".",
      reason: "The immutable Eve snapshot root was replaced or escaped during creation.",
      remediation: "Discard the mixed-generation candidate and retry from a clean snapshot.",
    });
  }
  let current = snapshotRoot;
  let currentCanonical = rootCanonical;
  for (const part of relativeDirectory.split("/").filter(Boolean)) {
    const currentObserved = await realpath(current).catch(() => undefined);
    if (currentObserved !== currentCanonical) {
      throw new EvePackagingError({
        code: "SOURCE_RACE",
        subject: safeRelativePath(snapshotRoot, current),
        reason: "The immutable Eve snapshot parent was replaced during creation.",
        remediation: "Discard the mixed-generation candidate and retry from a clean snapshot.",
      });
    }
    const next = join(current, part);
    const expectedCanonical = join(currentCanonical, part);
    const existing = await lstat(next).catch(() => undefined);
    if (existing === undefined) {
      await mkdir(next);
    }
    const details = await lstat(next).catch(() => undefined);
    const canonical = await realpath(next).catch(() => undefined);
    if (
      details === undefined ||
      !details.isDirectory() ||
      details.isSymbolicLink() ||
      canonical === undefined ||
      canonical !== expectedCanonical ||
      !isWithin(rootCanonical, resolve(canonical))
    ) {
      throw new EvePackagingError({
        code: "SOURCE_RACE",
        subject: safeRelativePath(snapshotRoot, next),
        reason: "The immutable Eve snapshot directory was replaced or escaped during creation.",
        remediation: "Discard the mixed-generation candidate and retry from a clean snapshot.",
      });
    }
    current = next;
    currentCanonical = canonical;
  }
}

async function copySnapshot(
  snapshotRoot: string,
  inputs: CapturedInputs,
): Promise<void> {
  for (const file of inputs.files) {
    const destination = join(snapshotRoot, file.relativePath);
    const parent = dirname(destination);
    await ensureSnapshotDirectory(snapshotRoot, parent);
    const canonicalRoot = await realpath(snapshotRoot).catch(() => undefined);
    const canonicalParent = await realpath(parent).catch(() => undefined);
    if (
      canonicalRoot === undefined ||
      canonicalParent === undefined ||
      !isWithin(canonicalRoot, resolve(canonicalParent))
    ) {
      throw new EvePackagingError({
        code: "SOURCE_RACE",
        subject: file.relativePath,
        reason: "The immutable Eve snapshot parent could not be proven contained before writing.",
        remediation: "Discard the mixed-generation candidate and retry from a clean snapshot.",
      });
    }
    await writeFile(destination, file.bytes, {
      flag: "wx",
      mode: file.mode,
    });
    const afterParent = await realpath(parent).catch(() => undefined);
    if (afterParent !== canonicalParent) {
      throw new EvePackagingError({
        code: "SOURCE_RACE",
        subject: file.relativePath,
        reason: "The immutable Eve snapshot parent changed during writing.",
        remediation: "Discard the mixed-generation candidate and retry from a clean snapshot.",
      });
    }
    await chmod(destination, file.mode).catch(() => undefined);
    const copied = await readStableFile(destination, snapshotRoot);
    if (copied.sha256 !== file.sha256 || copied.bytes.byteLength !== file.byteLength) {
      throw new EvePackagingError({
        code: "SOURCE_RACE",
        subject: file.relativePath,
        reason: "The immutable Eve snapshot did not retain the observed input bytes.",
        remediation: "Retry after the selected project is quiescent.",
      });
    }
  }
}

async function verifySnapshotInputs(
  snapshotRoot: string,
  inputs: CapturedInputs,
): Promise<void> {
  const generatedRoots = new Set([".dockerignore", ".output", "node_modules"]);
  const observedInputPaths: string[] = [];
  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    if (!await isContainedDirectory(snapshotRoot, directory)) {
      throw new EvePackagingError({
        code: "SOURCE_RACE",
        subject: relativeDirectory || ".",
        reason: "The immutable Eve snapshot directory escaped or changed during verification.",
        remediation: "Discard the mixed-generation candidate and retry from quiescent source bytes.",
      });
    }
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = relativeDirectory.length === 0
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      const firstSegment = relativePath.split("/")[0];
      if (firstSegment !== undefined && generatedRoots.has(firstSegment)) {
        continue;
      }
      if (
        relativePath === EVE_SANDBOX_CACHE_ROOT ||
        relativePath.startsWith(`${EVE_SANDBOX_CACHE_ROOT}/`)
      ) {
        continue;
      }
      const candidate = join(directory, entry.name);
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        if (!entry.isFile() || entry.isSymbolicLink()) {
          throw new EvePackagingError({
            code: "SOURCE_RACE",
            subject: relativePath,
            reason: "The immutable Eve snapshot gained an unsafe or unsupported input.",
            remediation: "Discard the mixed-generation candidate and retry from quiescent source bytes.",
          });
        }
        observedInputPaths.push(relativePath);
        continue;
      }
      await visit(candidate, relativePath);
    }
  };
  await visit(snapshotRoot, "");
  const expectedInputPaths = inputs.files.map((file) => file.relativePath).sort();
  observedInputPaths.sort();
  if (
    observedInputPaths.length !== expectedInputPaths.length ||
    observedInputPaths.some((path, index) => path !== expectedInputPaths[index])
  ) {
    throw new EvePackagingError({
      code: "SOURCE_RACE",
      subject: "snapshot input set",
      reason: "The immutable Eve snapshot gained or lost authored input paths during installation or build.",
      remediation: "Discard the mixed-generation candidate and retry from quiescent source bytes.",
    });
  }
  for (const file of inputs.files) {
    try {
      const observed = await readStableFile(
        join(snapshotRoot, file.relativePath),
        snapshotRoot,
      );
      if (
        observed.sha256 !== file.sha256 ||
        observed.bytes.byteLength !== file.byteLength ||
        observed.mode !== file.mode
      ) {
        throw new EvePackagingError({
          code: "SOURCE_RACE",
          subject: file.relativePath,
          reason: "The immutable Eve snapshot changed during installation or build.",
          remediation: "Discard the mixed-generation candidate and retry from quiescent source bytes.",
        });
      }
    } catch (error: unknown) {
      if (error instanceof EvePackagingError) {
        if (error.code === "SOURCE_RACE") throw error;
        throw new EvePackagingError({
          code: "SOURCE_RACE",
          subject: file.relativePath,
          reason: "The immutable Eve snapshot changed during installation or build.",
          remediation: "Discard the mixed-generation candidate and retry from quiescent source bytes.",
        });
      }
      throw error;
    }
  }
}

/**
 * A few parallel file readers for a tree walk. Results keep the walk's order, and
 * the failure reported is the one a serial walk would meet first.
 */
export function orderedReads<T>() {
  const results: Promise<T>[] = [];
  const running = new Set<Promise<unknown>>();
  return {
    async add(file: () => Promise<T>): Promise<void> {
      const result = file();
      results.push(result);
      const settled: Promise<unknown> = result.catch(() => undefined).then(() => running.delete(settled));
      running.add(settled);
      if (running.size >= 8) await Promise.race(running);
    },
    async collect(walk: Promise<void>): Promise<T[]> {
      await walk.catch(() => undefined);
      await Promise.all(running);
      const values: T[] = [];
      for (const result of results) values.push(await result);
      await walk;
      return values;
    },
  };
}

async function snapshotDigest(snapshotRoot: string): Promise<string> {
  type Entry = { readonly relativePath: string; readonly sha256: string; readonly byteLength: number };
  const reads = orderedReads<Entry>();
  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    if (!await isContainedDirectory(snapshotRoot, directory)) {
      throw new EvePackagingError({
        code: "SOURCE_RACE",
        subject: relativeDirectory || ".",
        reason: "The immutable Eve snapshot directory escaped or changed during digest capture.",
        remediation: "Discard the mixed-generation candidate and retry from a clean project snapshot.",
      });
    }
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = relativeDirectory.length === 0
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      const candidate = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = await realpath(candidate).catch(() => undefined);
        if (
          resolved === undefined ||
          !isWithin(snapshotRoot, resolve(resolved))
        ) {
          throw new EvePackagingError({
            code: "SOURCE_RACE",
            subject: relativePath,
            reason: "The immutable Eve snapshot contains a symbolic link that escapes its dependency tree.",
            remediation: "Discard the candidate and retry from a clean project snapshot.",
          });
        }
        const link = { relativePath, sha256: `link:${await readlink(candidate)}`, byteLength: 0 };
        await reads.add(async () => link);
        continue;
      }
      if (entry.isDirectory()) {
        await visit(candidate, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        throw new EvePackagingError({
          code: "SOURCE_RACE",
          subject: relativePath,
          reason: "The immutable Eve snapshot contains an unsupported file type.",
          remediation: "Discard the candidate and retry from a regular-file project tree.",
        });
      }
      await reads.add(async () => {
        const stable = await readStableFile(candidate, snapshotRoot);
        return { relativePath, sha256: stable.sha256, byteLength: stable.bytes.byteLength };
      });
    }
  };
  return sha256(jsonBytes(await reads.collect(visit(snapshotRoot, ""))));
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, jsonBytes(value), {
    flag: "wx",
    encoding: "utf8",
    mode: 0o600,
  });
}

const EVE_GENERATED_SNAPSHOT_ROOTS: Record<string, true> = {
  ".dockerignore": true,
  ".output": true,
  "node_modules": true,
};

/**
 * The authored Eve project source the runtime stage must carry so `eve start`
 * can resolve the project context (agent/, agents/ workspaces, flat layouts,
 * and the manifest). Returns validated top-level snapshot entries with every
 * capture-time exclusion still applied; generated roots are never source.
 */
export async function eveSnapshotSourceEntries(
  snapshotRoot: string,
): Promise<readonly string[]> {
  const entries = await readdir(snapshotRoot, { withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isDirectory()) continue;
    if (entry.isSymbolicLink()) continue;
    if (EVE_GENERATED_SNAPSHOT_ROOTS[entry.name] === true) continue;
    if (isPathExcluded(entry.name, undefined).excluded) continue;
    names.push(entry.name);
  }
  names.sort((left, right) => left.localeCompare(right));
  return names;
}

/**
 * False only when it is certain that pnpm runs no install script. Whatever is not recognised here, in any
 * place pnpm reads settings from, counts as "may run". .npmrc never reaches the snapshot.
 */
async function pnpmMayRunInstallScripts(snapshotRoot: string, version: string): Promise<boolean> {
  // Only these majors are known to run no dependency script that was not approved.
  if (!/^1[01]\./u.test(version)) return true;
  const entries = await readdir(snapshotRoot);
  // A hooks file can change any setting; a root binding.gyp is an implicit install script.
  if (entries.some((name) => /pnpmfile/iu.test(name) || name === "binding.gyp")) return true;
  const manifest = packageJsonObject(await readFile(join(snapshotRoot, "package.json")));
  const scripts = Object.keys((manifest.scripts ?? {}) as object);
  if (scripts.some((name) => PNPM_INSTALL_SCRIPTS.has(name))) return true;
  const settings = Object.entries((manifest.pnpm ?? {}) as Record<string, unknown>);
  if (!settings.every(([key, value]) => key === "ignoredBuiltDependencies" || key === "ignoredOptionalDependencies" ||
      (key === "allowBuilds" && typeof value === "object" && value !== null &&
        Object.values(value).every((allowed) => allowed === false)))) return true;
  // Git, tarball and local dependencies can run scripts no approval list covers.
  const lockfile = await readFile(join(snapshotRoot, "pnpm-lock.yaml"), "utf8");
  if (/(?:^|[\s'"@(])(?:link|file|workspace):/mu.test(lockfile) || lockfile.split(/\r?\n/u).some((line) =>
    line.includes("resolution:") && !/^ +resolution: \{integrity: sha\d+-[A-Za-z0-9+/=]+\}$/u.test(line))) return true;
  return entries.includes("pnpm-workspace.yaml") &&
    !pnpmWorkspaceOnlyRefuses(await readFile(join(snapshotRoot, "pnpm-workspace.yaml"), "utf8"));
}

/**
 * True only when every line of pnpm-workspace.yaml is one of a few settings that cannot make a script run,
 * in its plainest spelling. Anything else is not read as YAML; it is simply not recognised.
 */
function pnpmWorkspaceOnlyRefuses(text: string): boolean {
  const lines = text.replace(/\r\n/gu, "\n");
  // YAML also breaks lines on characters that split("\n") does not.
  if (/[^\n\x20-\x7e]/u.test(lines)) return false;
  const name = String.raw`(?:"[^"\\]*"|'[^']*'|[\w@][\w@./*~+-]*)`;
  const end = String.raw`(?: +#.*| *)$`;
  const scalar = new RegExp(`^(?:minimumReleaseAge|minimumReleaseAgeStrict|strictDepBuilds): +(?:\\d+|true|false)${end}`, "u");
  const map = new RegExp(`^allowBuilds:${end}`, "u");
  const list = new RegExp(`^(?:ignoredBuiltDependencies|ignoredOptionalDependencies|minimumReleaseAgeExclude):${end}`, "u");
  const refusal = new RegExp(`^( +)${name}: +false${end}`, "u");
  const item = new RegExp(`^( *)- +${name}${end}`, "u");
  let entry: RegExp | undefined;
  let indent: string | undefined;
  for (const line of lines.split("\n")) {
    if (/^ *(?:#.*)?$/u.test(line)) continue;
    const found = entry?.exec(line);
    if (found && (indent ??= found[1]) === found[1]) continue;
    indent = undefined;
    entry = map.test(line) ? refusal : list.test(line) ? item : undefined;
    if (entry === undefined && !scalar.test(line)) return false;
  }
  return true;
}

async function writeDockerBuildFiles(options: {
  readonly snapshotRoot: string;
  readonly dockerfilePath: string;
  readonly nodeImage: EveNodeImage;
  readonly packageManager: EvePackageManager;
  readonly lockfilePath: "pnpm-lock.yaml" | "package-lock.json";
  readonly packageManagerVersion: string;
  readonly lockfileSha256: string;
  readonly dockerSandbox: boolean;
}): Promise<void> {
  const image = imageReference(
    options.nodeImage,
    "The Linux/amd64 builder requires an immutable Node 24 image digest.",
    "Supply a verified Node 24 image reference and sha256 digest.",
  );
  const installSources = ["package.json", options.lockfilePath];
  if (
    (await lstat(join(options.snapshotRoot, "pnpm-workspace.yaml"))
      .catch(() => undefined))?.isFile() === true
  ) {
    installSources.push("pnpm-workspace.yaml");
  }
  const runtimeSourceCopies = (await eveSnapshotSourceEntries(options.snapshotRoot))
    .map((name) =>
      `COPY --from=builder ${JSON.stringify([`/workspace/${name}`, `/app/${name}`])}`
    )
    .join("\n");
  const npm = options.packageManager === "npm";
  const lockCheck = `test "$(sha256sum ${options.lockfilePath} | cut -d ' ' -f1)" = "${options.lockfileSha256}"`;
  const managerSetup = npm
    ? `npm install --global npm@${options.packageManagerVersion} --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ && test "$(npm --version)" = "${options.packageManagerVersion}"`
    : `corepack enable && corepack prepare pnpm@${options.packageManagerVersion} --activate && test "$(corepack pnpm --version)" = "${options.packageManagerVersion}"`;
  const install = npm
    ? "npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/"
    : "corepack pnpm install --frozen-lockfile --config.node-linker=hoisted --config.strict-dep-builds=false";
  const productionInstall = npm
    ? `${install} --omit=dev`
    : "corepack pnpm install --frozen-lockfile --prod --config.node-linker=hoisted --config.strict-dep-builds=false";
  const policy = npm ? "" : ` && ${IGNORED_BUILDS_GUARD}`;
  // Production dependencies come from the frozen install, before any source is copied, so a source edit keeps
  // them cached. An install that needs the source, or could run a script that reads it, waits for it.
  const manifest = await readFile(join(options.snapshotRoot, "package.json"), "utf8");
  const needsSource = /"workspaces"\s*:|(?:link|file):/u.test(manifest) ||
    (!npm && await pnpmMayRunInstallScripts(options.snapshotRoot, options.packageManagerVersion));
  const dockerfile = `# syntax=docker/dockerfile:1
FROM --platform=linux/amd64 ${image} AS installed
WORKDIR /workspace
COPY ${JSON.stringify([...installSources, "./"])}
RUN ${managerSetup} \\
  && ${lockCheck} \\
  && ${install}${policy} \\
  && ${lockCheck}

FROM installed AS builder
COPY . ./
${options.dockerSandbox ? `${dockerBuildStubLine}\n` : ""}RUN test -x ./node_modules/.bin/eve \\
  && ${options.dockerSandbox ? "EVE_DOCKER_PATH=/usr/local/bin/eden-build-docker " : ""}./node_modules/.bin/eve build \\
  && mkdir -p .eve/sandbox-cache
# Eve's build summary names every schedule with its cron, the TypeScript ones
# included; the compiled agent entry does not. It sits outside .output, so it
# is copied beside the compiled facts for the reader. Absent on an Eve that
# writes none, which the reader then reports.
RUN test ! -f .eve/agent-summary.json \\
  || { mkdir -p .output/.eve && cp .eve/agent-summary.json .output/.eve/agent-summary.json; }
RUN ${lockCheck}

FROM ${needsSource ? "builder" : "installed"} AS runtime-deps
RUN rm -rf node_modules \\
  && ${productionInstall}${policy} \\
  && ${lockCheck} \\
  && for l in node_modules/.bin/*; do t=$(readlink "$l") || continue; case "$t" in /*) ln -sfn "$(realpath --relative-to=node_modules/.bin "$t")" "$l" ;; esac; done
RUN ${lockCheck}

FROM --platform=linux/amd64 ${image} AS runtime
WORKDIR /app
ENV HOST=0.0.0.0 \\
    NITRO_HOST=0.0.0.0 \\
    PORT=8080 \\
    NITRO_PORT=8080 \\
    NODE_ENV=production
COPY --from=builder /workspace/.output /app/.output
# Eve's prepared just-bash sandbox template: the builder stage's eve build
# prewarm wrote it under /workspace/.eve/sandbox-cache, and the runtime sandbox
# resolves it at /app/.eve/sandbox-cache (bash/read_file/write_file fail
# without it). The mkdir in the build step guarantees the source exists even
# when this Eve build prepared no template.
COPY --from=builder /workspace/.eve/sandbox-cache /app/.eve/sandbox-cache
${runtimeSourceCopies}
COPY --from=runtime-deps /workspace/node_modules /app/node_modules
EXPOSE 8080
ENTRYPOINT ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"]
`;
  const dockerignore = `node_modules
.output
.eden
.git
.env*
.npmrc
.yarnrc*
*.pem
*.key
`;
  await writeFile(options.dockerfilePath, dockerfile, {
    flag: "wx",
    encoding: "utf8",
    mode: 0o600,
  });
  await writeFile(join(options.snapshotRoot, ".dockerignore"), dockerignore, {
    flag: "wx",
    encoding: "utf8",
    mode: 0o600,
  });
}

async function resolveProjectLocalEve(
  snapshotRoot: string,
): Promise<{ readonly version: string; readonly path: string }> {
  const binPath = join(snapshotRoot, "node_modules/.bin/eve");
  const binDetails = await lstat(binPath).catch(() => undefined);
  if (
    binDetails === undefined ||
    (!binDetails.isFile() && !binDetails.isSymbolicLink())
  ) {
    throw new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: "node_modules/.bin/eve",
      reason: "The installed project-local Eve executable is missing.",
      remediation: "Declare Eve in the project dependencies and use the frozen pnpm install.",
    });
  }
  const resolved = await realpath(binPath).catch(() => undefined);
  const nodeModulesRoot = resolve(join(snapshotRoot, "node_modules"));
  if (
    resolved === undefined ||
    !isWithin(nodeModulesRoot, resolve(resolved))
  ) {
    throw new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: "node_modules/.bin/eve",
      reason: "The Eve executable resolves outside the isolated project dependency tree.",
      remediation: "Remove the global or escaping Eve executable and install Eve locally.",
    });
  }
  const resolvedDetails = await lstat(resolved).catch(() => undefined);
  if (
    resolvedDetails === undefined ||
    !resolvedDetails.isFile() ||
    (resolvedDetails.mode & 0o111) === 0
  ) {
    throw new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: "node_modules/.bin/eve",
      reason: "The project-local Eve executable is not a readable executable file.",
      remediation: "Install a regular executable Eve package through the pinned lockfile and retry.",
    });
  }
  let current = dirname(resolved);
  while (isWithin(nodeModulesRoot, current) && current !== nodeModulesRoot) {
    const packagePath = join(current, "package.json");
    const packageDetails = await lstat(packagePath).catch(() => undefined);
    if (packageDetails?.isFile() === true && !packageDetails.isSymbolicLink()) {
      let packageValue: unknown;
      try {
        packageValue = JSON.parse((await readFile(packagePath)).toString("utf8")) as unknown;
      } catch {
        packageValue = undefined;
      }
      if (
        typeof packageValue === "object" &&
        packageValue !== null &&
        !Array.isArray(packageValue) &&
        (packageValue as { readonly name?: unknown }).name === "eve" &&
        typeof (packageValue as { readonly version?: unknown }).version === "string" &&
        (packageValue as { readonly version: string }).version.length > 0
      ) {
        return {
          version: (packageValue as { readonly version: string }).version,
          path: "node_modules/.bin/eve",
        };
      }
    }
    current = dirname(current);
  }
  const directPackagePath = await realpath(
    join(nodeModulesRoot, "eve", "package.json"),
  ).catch(() => undefined);
  if (
    directPackagePath !== undefined &&
    isWithin(nodeModulesRoot, directPackagePath)
  ) {
    let directValue: unknown;
    try {
      directValue = JSON.parse(
        (await readFile(directPackagePath)).toString("utf8"),
      ) as unknown;
    } catch {
      directValue = undefined;
    }
    if (
      typeof directValue === "object" &&
      directValue !== null &&
      !Array.isArray(directValue) &&
      (directValue as { readonly name?: unknown }).name === "eve" &&
      typeof (directValue as { readonly version?: unknown }).version ===
        "string" &&
      (directValue as { readonly version: string }).version.length > 0
    ) {
      return {
        version: (directValue as { readonly version: string }).version,
        path: "node_modules/.bin/eve",
      };
    }
  }
  throw new EvePackagingError({
    code: "DEPENDENCY_AMBIGUITY",
    subject: "node_modules/.bin/eve",
    reason: "The project-local Eve executable has no readable installed package version.",
    remediation: "Install Eve through the pinned lockfile and retry.",
  });
}

async function scanGeneratedOutput(
  snapshotRoot: string,
): Promise<EveProjectOutput> {
  const readGeneratedFile = async (
    path: string,
    subject: string,
  ): Promise<StableFile> => {
    try {
      return await readStableFile(path, snapshotRoot);
    } catch {
      throw new EvePackagingError({
        code: "UNSUPPORTED_EVE_OUTPUT",
        subject,
        reason: "The generated Eve output is unreadable or changed during validation.",
        remediation: "Regenerate the Eve output inside the immutable snapshot and retry.",
      });
    }
  };
  const outputRoot = join(snapshotRoot, ".output");
  const outputDetails = await lstat(outputRoot).catch(() => undefined);
  const outputCanonical = await realpath(outputRoot).catch(() => undefined);
  if (
    outputDetails === undefined ||
    !outputDetails.isDirectory() ||
    outputDetails.isSymbolicLink() ||
    outputCanonical === undefined ||
    !isWithin(snapshotRoot, resolve(outputCanonical))
  ) {
    throw new EvePackagingError({
      code: "UNSUPPORTED_EVE_OUTPUT",
      subject: ".output",
      reason: "The project-local Eve build output is missing or escapes the immutable snapshot.",
      remediation: "Regenerate .output as a regular directory inside the isolated build snapshot.",
    });
  }
  const entrypoint = join(snapshotRoot, EVE_ENTRYPOINT);
  const entryDetails = await lstat(entrypoint).catch(() => undefined);
  if (
    entryDetails === undefined ||
    !entryDetails.isFile() ||
    entryDetails.isSymbolicLink()
  ) {
    throw new EvePackagingError({
      code: "UNSUPPORTED_EVE_OUTPUT",
      subject: EVE_ENTRYPOINT,
      reason: "The project-local Eve build did not produce a regular Nitro server entrypoint.",
      remediation: "Fix the project-local Eve build so .output/server/index.mjs is generated inside the snapshot.",
    });
  }
  const files: Array<{ readonly relativePath: string; readonly sha256: string; readonly byteLength: number }> = [];
  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    if (!await isContainedDirectory(snapshotRoot, directory)) {
      throw new EvePackagingError({
        code: "UNSUPPORTED_EVE_OUTPUT",
        subject: `.output/${relativeDirectory}`,
        reason: "Generated Eve output escaped or changed during validation.",
        remediation: "Regenerate output as regular files inside the immutable build snapshot.",
      });
    }
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = relativeDirectory.length === 0
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      const candidate = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new EvePackagingError({
          code: "UNSUPPORTED_EVE_OUTPUT",
          subject: `.output/${relativePath}`,
          reason: "Generated Eve output contains a symbolic-link escape or unsupported link.",
          remediation: "Regenerate output as regular files inside the immutable build snapshot.",
        });
      }
      if (entry.isDirectory()) {
        await visit(candidate, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        throw new EvePackagingError({
          code: "UNSUPPORTED_EVE_OUTPUT",
          subject: `.output/${relativePath}`,
          reason: "Generated Eve output contains an unsupported file type.",
          remediation: "Remove special files from the Eve build output and retry.",
        });
      }
      const stable = await readGeneratedFile(candidate, `.output/${relativePath}`);
      files.push({
        relativePath: `.output/${relativePath}`,
        sha256: stable.sha256,
        byteLength: stable.bytes.byteLength,
      });
    }
  };
  await visit(outputRoot, "");
  const entryStable = await readGeneratedFile(entrypoint, EVE_ENTRYPOINT);
  if (entryStable.bytes.byteLength === 0) {
    throw new EvePackagingError({
      code: "UNSUPPORTED_EVE_OUTPUT",
      subject: EVE_ENTRYPOINT,
      reason: "The project-local Eve build produced an empty Nitro server entrypoint.",
      remediation: "Regenerate .output/server/index.mjs from the project-local Eve build.",
    });
  }
  try {
    await execFileAsync(
      process.execPath,
      ["--check", entrypoint],
      {
        cwd: snapshotRoot,
        env: {
          PATH: process.env.PATH,
          NODE_PATH: undefined,
          NODE_OPTIONS: undefined,
        },
        maxBuffer: 1024 * 1024,
      },
    );
  } catch {
    throw new EvePackagingError({
      code: "UNSUPPORTED_EVE_OUTPUT",
      subject: EVE_ENTRYPOINT,
      reason: "The generated Nitro server entrypoint is not valid JavaScript.",
      remediation: "Fix the project-local Eve build so .output/server/index.mjs passes Node syntax validation.",
    });
  }
  return {
    entrypointPath: EVE_ENTRYPOINT,
    sha256: entryStable.sha256,
    regularFile: true,
    symlinkEscape: false,
    outputDigest: sha256(jsonBytes(files)),
    fileCount: files.length,
  };
}

/**
 * A generous sanity bound for the prepared sandbox-template tree (templates
 * carry the sandbox filesystem seeds and authored skills; the minimal Eve
 * fixture produces ~1 KiB). Anything larger means the builder extracted more
 * than Eve's build-time prewarm could have written.
 */
const EVE_SANDBOX_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Validates the prepared sandbox-template tree the builder extracted into
 * `<snapshot>/.eve/sandbox-cache` with the same rigor as `.output`: regular
 * files and directories only, no symbolic links, no special files, stable
 * reads inside the immutable snapshot, and a total-size sanity bound.
 * Returns `null` when this Eve build prepared no sandbox template.
 */
async function scanGeneratedSandboxCache(
  snapshotRoot: string,
  dockerSandbox: boolean,
): Promise<EveSandboxCacheOutput | null> {
  const cacheRoot = join(snapshotRoot, EVE_SANDBOX_CACHE_ROOT);
  const rootDetails = await lstat(cacheRoot).catch(() => undefined);
  if (rootDetails === undefined) return null;
  const rootCanonical = await realpath(cacheRoot).catch(() => undefined);
  if (
    !rootDetails.isDirectory() ||
    rootDetails.isSymbolicLink() ||
    rootCanonical === undefined ||
    !isWithin(snapshotRoot, resolve(rootCanonical))
  ) {
    throw new EvePackagingError({
      code: "UNSUPPORTED_EVE_OUTPUT",
      subject: EVE_SANDBOX_CACHE_ROOT,
      reason: "The prepared sandbox template root is missing, a symbolic link, or escapes the immutable snapshot.",
      remediation: "Rebuild the candidate so the isolated builder extracts a regular .eve/sandbox-cache directory.",
    });
  }
  const files: Array<{ readonly relativePath: string; readonly sha256: string; readonly byteLength: number }> = [];
  let totalBytes = 0;
  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    if (!await isContainedDirectory(snapshotRoot, directory)) {
      throw new EvePackagingError({
        code: "UNSUPPORTED_EVE_OUTPUT",
        subject: relativeDirectory,
        reason: "The prepared sandbox template tree escaped or changed during validation.",
        remediation: "Rebuild the candidate so the isolated builder extracts regular template files.",
      });
    }
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = relativeDirectory.length === 0
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      if (relativeDirectory === "" && entry.name !== "just-bash" && !(dockerSandbox && entry.name === "docker")) {
        throw new EvePackagingError({
          code: "EVE_SANDBOX_PROVIDER",
          subject: `${EVE_SANDBOX_CACHE_ROOT}/${entry.name}`,
          reason: `The Eve build prepared a ${entry.name} sandbox template; Eden supports only just-bash templates.`,
          remediation: "Replace the sandbox module with the explicit JustBash environment in docs/deploy.md, run npm install just-bash (or pnpm add just-bash), commit the module and lockfile, then retry eden preflight without EVE_DEV.",
        });
      }
      const candidate = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new EvePackagingError({
          code: "UNSUPPORTED_EVE_OUTPUT",
          subject: `${EVE_SANDBOX_CACHE_ROOT}/${relativePath}`,
          reason: "The prepared sandbox template tree contains a symbolic link.",
          remediation: "Rebuild the candidate so the isolated builder extracts regular template files only.",
        });
      }
      if (entry.isDirectory()) {
        await visit(candidate, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        throw new EvePackagingError({
          code: "UNSUPPORTED_EVE_OUTPUT",
          subject: `${EVE_SANDBOX_CACHE_ROOT}/${relativePath}`,
          reason: "The prepared sandbox template tree contains a device, socket, FIFO, or other unsupported file.",
          remediation: "Rebuild the candidate so the isolated builder extracts regular template files only.",
        });
      }
      let stable: StableFile;
      try {
        stable = await readStableFile(candidate, snapshotRoot);
      } catch {
        throw new EvePackagingError({
          code: "UNSUPPORTED_EVE_OUTPUT",
          subject: `${EVE_SANDBOX_CACHE_ROOT}/${relativePath}`,
          reason: "The prepared sandbox template file is unreadable or changed during validation.",
          remediation: "Rebuild the candidate so the isolated builder extracts a stable template tree.",
        });
      }
      totalBytes += stable.bytes.byteLength;
      if (totalBytes > EVE_SANDBOX_CACHE_MAX_BYTES) {
        throw new EvePackagingError({
          code: "UNSUPPORTED_EVE_OUTPUT",
          subject: EVE_SANDBOX_CACHE_ROOT,
          reason: `The prepared sandbox template tree exceeds the ${EVE_SANDBOX_CACHE_MAX_BYTES}-byte sanity bound.`,
          remediation: "Rebuild the candidate; the extracted template tree must contain only Eve's prepared templates.",
        });
      }
      files.push({
        relativePath: `${EVE_SANDBOX_CACHE_ROOT}/${relativePath}`,
        sha256: stable.sha256,
        byteLength: stable.bytes.byteLength,
      });
    }
  };
  await visit(cacheRoot, "");
  return {
    present: true,
    root: EVE_SANDBOX_CACHE_ROOT,
    outputDigest: sha256(jsonBytes(files)),
    fileCount: files.length,
    totalBytes,
  };
}

async function assertGeneratedTreesExcludeSecrets(
  snapshotRoot: string,
): Promise<void> {
  const roots = [
    join(snapshotRoot, "node_modules"),
    join(snapshotRoot, ".output"),
    join(snapshotRoot, EVE_SANDBOX_CACHE_ROOT),
  ];
  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    if (!await isContainedDirectory(snapshotRoot, directory)) {
      throw new EvePackagingError({
        code: "SECRET_EXCLUSION_FAILED",
        subject: relativeDirectory,
        reason: "The generated Eve runtime closure escaped or changed during secret validation.",
        remediation: "Regenerate dependencies and output inside the immutable project snapshot.",
      });
    }
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const relativePath = relativeDirectory.length === 0
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      const candidate = join(directory, entry.name);
      if (
        isEnvironmentFile(entry.name) ||
        isCredentialPath(relativePath, entry.isFile())
      ) {
        throw new EvePackagingError({
          code: "SECRET_EXCLUSION_FAILED",
          subject: relativePath,
          reason: "The generated Eve runtime closure contains a credential or environment file.",
          remediation: "Remove credential material from the project dependency/output closure and retry.",
        });
      }
      if (entry.isSymbolicLink()) {
        const resolved = await realpath(candidate).catch(() => undefined);
        if (
          resolved === undefined ||
          !isWithin(snapshotRoot, resolve(resolved))
        ) {
          throw new EvePackagingError({
            code: "SECRET_EXCLUSION_FAILED",
            subject: relativePath,
            reason: "The generated Eve runtime closure contains an escaping symbolic link.",
            remediation: "Regenerate dependencies and output without links outside the immutable snapshot.",
          });
        }
        continue;
      }
      if (entry.isDirectory()) {
        await visit(candidate, relativePath);
      }
    }
  };
  for (const root of roots) {
    const details = await lstat(root).catch(() => undefined);
    if (details?.isSymbolicLink()) {
      throw new EvePackagingError({
        code: "SECRET_EXCLUSION_FAILED",
        subject: relative(snapshotRoot, root),
        reason: "The generated Eve runtime closure root is a symbolic link.",
        remediation: "Regenerate dependencies and output as regular directories inside the immutable snapshot.",
      });
    }
    if (details?.isDirectory() === true) {
      const canonical = await realpath(root).catch(() => undefined);
      if (
        canonical === undefined ||
        !isWithin(snapshotRoot, resolve(canonical))
      ) {
        throw new EvePackagingError({
          code: "SECRET_EXCLUSION_FAILED",
          subject: relative(snapshotRoot, root),
          reason: "The generated Eve runtime closure root escapes the immutable snapshot.",
          remediation: "Regenerate dependencies and output inside the isolated project snapshot.",
        });
      }
      await visit(root, relative(root, root));
    }
  }
}

export function safeError(
  error: EvePackagingError,
): EveProjectPackagingResult["error"] {
  return {
    code: error.code,
    subject: error.subject,
    reason: error.message,
    remediation: error.remediation,
  };
}

/**
 * The reported BuildKit step decides the classification: an echoed
 * `RUN corepack pnpm install --frozen-lockfile` line from an earlier cached
 * step must not relabel a failing `eve build` step as a pnpm install failure.
 */
function failingDockerStepCommand(stderr: string): string | undefined {
  let command: string | undefined;
  let position = -1;
  for (const pattern of [
    /process "([^"]+)" did not complete/gu,
    /executor failed running \[([^\]]+)\]/gu,
    /The command '([^']+)' returned a non-zero code/gu,
  ]) {
    for (const match of stderr.matchAll(pattern)) {
      if (match.index >= position) {
        position = match.index;
        command = match[1];
      }
    }
  }
  return command;
}

function classifyPnpmInstallFailure(stderr: string): EvePackagingError | undefined {
  if (/ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION/u.test(stderr)) {
    return new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: "ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION",
      reason: "The isolated pinned pnpm install rejected a dependency that is newer than the project's minimumReleaseAge policy.",
      remediation: "Wait until the release ages past the minimumReleaseAge cutoff, or name the exact pin in minimumReleaseAgeExclude inside the project pnpm-workspace.yaml.",
    });
  }
  if (/ERR_PNPM_(?:OUTDATED_LOCKFILE|LOCKFILE_MISSING_DEPENDENCY)/u.test(stderr)) {
    return new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: "frozen pnpm install",
      reason: "The isolated pinned pnpm install could not complete without changing or bypassing the lockfile.",
      remediation: "Regenerate pnpm-lock.yaml with the declared pnpm version and retry without relaxing frozen mode.",
    });
  }
  if (/ERR_PNPM_IGNORED_BUILDS/u.test(stderr)) {
    return new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: "ERR_PNPM_IGNORED_BUILDS",
      reason: "The isolated pinned pnpm install refused dependency build scripts that the project pnpm policy neither allows nor ignores (the known-optional cbor-extract addon is already exempted by Eden).",
      remediation: "Name the dependency under allowBuilds or ignoredBuiltDependencies in the project pnpm-workspace.yaml and retry.",
    });
  }
  const pnpmErrorCode = /ERR_PNPM_[A-Z0-9_]+/u.exec(stderr)?.[0];
  if (pnpmErrorCode !== undefined) {
    return new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: pnpmErrorCode,
      reason: `The isolated pinned pnpm install failed with ${pnpmErrorCode}.`,
      remediation: "Fix the pnpm failure reported by the isolated build without relaxing the frozen lockfile or the declared pnpm pin, then retry.",
    });
  }
  return undefined;
}

function classifyNpmInstallFailure(stderr: string): EvePackagingError | undefined {
  if (!/\bnpm (?:ci|install|error|ERR!)/u.test(stderr)) return undefined;
  const code = /npm (?:error|ERR!) code ([A-Z0-9_]+)/u.exec(stderr)?.[1];
  return new EvePackagingError({
    code: "DEPENDENCY_AMBIGUITY",
    subject: code === undefined ? "frozen npm install" : `npm ${code}`,
    reason: "The isolated pinned npm install could not complete with the captured lockfile and disabled lifecycle scripts.",
    remediation: "Fix the reported npm failure; regenerate package-lock.json with the selected exact npm version if it is out of sync. Use public registry dependencies without .npmrc credentials or dependency build scripts.",
  });
}

/**
 * The failing BuildKit step's own output (`#<step> <seconds> <line>`), last 20
 * lines, so Eve's error reaches the user instead of a generic build failure.
 */
function failingDockerStepOutput(stderr: string): string | undefined {
  const step = [...stderr.matchAll(/^#(\d+) ERROR:/gmu)].at(-1)?.[1];
  if (step === undefined) return undefined;
  const lines = [...stderr.matchAll(new RegExp(`^#${step} \\d+\\.\\d+ (.*)$`, "gmu"))]
    .map((match) => (match[1] ?? "").trimEnd())
    .filter((line) => line.length > 0)
    .slice(-20);
  if (lines.length === 0) return undefined;
  const output = lines.join("\n");
  return output.length > 2000 ? `…${output.slice(-2000)}` : output;
}

function classifyEveBuildFailure(stderr: string): EvePackagingError {
  const output = failingDockerStepOutput(stderr);
  const reported = output === undefined ? "" : `\nEve reported:\n${output}`;
  if (/\bjust-bash\b/u.test(stderr)) {
    return new EvePackagingError({
      code: "EVE_BUILD_FAILED",
      subject: "eve build",
      reason: `The project-local Eve build failed inside the isolated Linux/amd64 builder because Eve's default sandbox needs just-bash where no Docker daemon or /dev/kvm exists.${reported}`,
      remediation: "Declare just-bash as a production dependency of the Eve project, regenerate its package-manager lockfile, and retry.",
    });
  }
  return new EvePackagingError({
    code: "EVE_BUILD_FAILED",
    subject: "eve build",
    reason: `The project-local Eve build failed inside the isolated Linux/amd64 builder.${reported}`,
    remediation: "Fix the error Eve reported (run eve build locally to reproduce it) and retry.",
  });
}

function classifyDockerBuildFailure(error: unknown): EvePackagingError {
  const stderr = typeof error === "object" &&
      error !== null &&
      "stderr" in error &&
      typeof (error as { readonly stderr?: unknown }).stderr === "string"
    ? (error as { readonly stderr: string }).stderr
    : "";
  const step = failingDockerStepCommand(stderr);
  if (step !== undefined) {
    if (/\beve\b/u.test(step) && /\bbuild\b/u.test(step)) {
      return classifyEveBuildFailure(stderr);
    }
    if (/\bnpm\b/u.test(step)) {
      return classifyNpmInstallFailure(`npm ci\n${stderr}`) as EvePackagingError;
    }
    if (/pnpm|corepack/u.test(step)) {
      const pnpmFailure = classifyPnpmInstallFailure(stderr);
      if (pnpmFailure !== undefined) return pnpmFailure;
      return new EvePackagingError({
        code: "DEPENDENCY_AMBIGUITY",
        subject: "frozen pnpm install",
        reason: "The isolated pinned pnpm toolchain or install step did not complete inside the builder.",
        remediation: "Keep the declared exact pnpm version and the frozen lockfile; fix the reported toolchain or install failure and retry.",
      });
    }
  }
  const pnpmFailure = classifyPnpmInstallFailure(stderr);
  if (pnpmFailure !== undefined) return pnpmFailure;
  const npmFailure = classifyNpmInstallFailure(stderr);
  if (npmFailure !== undefined) return npmFailure;
  if (/\bjust-bash\b|Cannot find package/u.test(stderr)) {
    return classifyEveBuildFailure(stderr);
  }
  if (/eve build/u.test(stderr)) {
    return classifyEveBuildFailure(stderr);
  }
  if (/frozen-lockfile|pnpm --version/u.test(stderr)) {
    return new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: "frozen pnpm install",
      reason: "The isolated pinned pnpm toolchain or install step did not complete inside the builder.",
      remediation: "Keep the declared exact pnpm version and the frozen lockfile; fix the reported toolchain or install failure and retry.",
    });
  }
  if (/node_modules\/\.bin\/eve|test -x/u.test(stderr)) {
    return new EvePackagingError({
      code: "DEPENDENCY_AMBIGUITY",
      subject: "node_modules/.bin/eve",
      reason: "The isolated build could not resolve the project-local Eve executable.",
      remediation: "Declare Eve as a project dependency and retry with the frozen lockfile.",
    });
  }
  return new EvePackagingError({
    code: "DOCKER_PLATFORM_BLOCKED",
    subject: "Docker/OrbStack",
    reason: "The isolated Linux/amd64 Eve builder was unavailable or failed before a verified image was produced.",
    remediation: "Start Docker/OrbStack with BuildKit and retry without changing the project inputs.",
  });
}

function blockedResult(
  error: EvePackagingError,
  extra: Partial<Pick<EveProjectPackagingResult, "writtenPaths">> = {},
): EveProjectPackagingResult {
  return {
    schemaVersion: 1,
    worker: "eve-packaging-worker",
    operation: "local-package",
    status: "blocked",
    returnCode: error.code,
    deployable: false,
    project: null,
    candidate: null,
    snapshot: null,
    toolchain: null,
    image: null,
    secrets: {
      runtimeVariableNames: [],
      valuesRecorded: false,
      excludedFromSnapshot: true,
      excludedFromBuildEnvironment: true,
      excludedFromDockerContext: true,
      excludedFromImage: true,
      excludedFromHistory: true,
      excludedFromManifestsAndLogs: true,
      redactionRegisteredBeforeChildren: false,
    },
    checks: [{
      id: error.code,
      status: "blocked",
      subject: error.subject,
      reason: error.message,
      remediation: error.remediation,
    }],
    candidateImageId: null,
    candidateImageRetainedLocally: false,
    writtenPaths: extra.writtenPaths ?? [],
    error: safeError(error),
  };
}


async function currentInputIdentity(
  runtimeConfig: EveRuntimeConfigExclusion | undefined,
): Promise<string | undefined> {
  const token = (
    value: string | EveRuntimeInputIdentity | undefined,
  ): string | undefined => {
    if (typeof value === "string") return value;
    return value?.token;
  };
  if (runtimeConfig?.readInputIdentity !== undefined) {
    return token(await runtimeConfig.readInputIdentity());
  }
  return token(runtimeConfig?.inputIdentity);
}

async function sourceRaceErrorIfChanged(
  root: string,
  initial: CapturedInputs,
  initialInputIdentity: string | undefined,
  runtimeConfig: EveRuntimeConfigExclusion | undefined,
  artifactRoot: string,
  requestedRoot: string,
): Promise<EvePackagingError | undefined> {
  const requestedDetails = await lstat(requestedRoot).catch(() => undefined);
  const requestedCanonical = await realpath(requestedRoot).catch(() => undefined);
  if (
    requestedDetails === undefined ||
    !requestedDetails.isDirectory() ||
    requestedDetails.isSymbolicLink() ||
    requestedCanonical !== root
  ) {
    return new EvePackagingError({
      code: "SOURCE_RACE",
      subject: "project root",
      reason: "The explicitly selected Eve project root changed during packaging.",
      remediation: "Retry only after the selected canonical project root is quiescent.",
    });
  }
  let latestIdentity: string | undefined;
  try {
    latestIdentity = await currentInputIdentity(runtimeConfig);
  } catch {
    return new EvePackagingError({
      code: "SOURCE_RACE",
      subject: "runtime configuration identity",
      reason: "The explicit environment identity could not be revalidated safely.",
      remediation: "Retry after the deployment-safety runtime-config seam is stable.",
    });
  }
  let latest: CapturedInputs;
  try {
    latest = await captureInputs(
      root,
      runtimeConfig,
      artifactRoot,
      latestIdentity,
      requestedRoot,
    );
  } catch (error: unknown) {
    if (error instanceof EvePackagingError) {
      if (error.code === "EVE_ENV_FILE_SOURCE_ALIAS" || error.code === "EVE_AWS_CREDENTIALS_IN_PROJECT") return error;
      return new EvePackagingError({
        code: "SOURCE_RACE",
        subject: error.subject,
        reason: "The selected Eve inputs changed or became unsafe during revalidation.",
        remediation: "Retry only after the selected project and its lockfile are quiescent.",
      });
    }
    return new EvePackagingError({
      code: "SOURCE_RACE",
      subject: "project inputs",
      reason: "The selected Eve inputs could not be revalidated safely.",
      remediation: "Retry only after the selected project and its lockfile are quiescent.",
    });
  }
  if (
    initialInputIdentity !== latestIdentity ||
    !sourceInputsEqual(initial, latest)
  ) {
    return new EvePackagingError({
      code: "SOURCE_RACE",
      subject: "project inputs",
      reason: "The selected Eve source, lockfile, configuration, or explicit environment identity changed during packaging.",
      remediation: "Retry only after all selected inputs are quiescent; the mixed-generation candidate was discarded.",
    });
  }
  return undefined;
}

export async function buildEveProjectSnapshot(
  options: EveProjectSnapshotOptions,
): Promise<EveProjectPackagingResult> {
  let roots: { readonly requestedRoot: string; readonly canonicalRoot: string };
  let initialInputs: CapturedInputs;
  let contract: ProjectContract;
  let initialRuntimeInputIdentity: string | undefined;
  let dockerSandbox = false;
  try {
    roots = await assertCanonicalRoot(options.projectRoot);
    await assertRequiredRootInputs(roots.canonicalRoot);
    if (
      options.runtimeConfig !== undefined &&
      options.runtimeConfig.redactionRegistered !== true
    ) {
      throw new EvePackagingError({
        code: "SECRET_EXCLUSION_FAILED",
        subject: "runtime configuration",
        reason: "Runtime configuration redaction was not registered before the isolated builder would start.",
        remediation: "Register the deployment-safety redaction handle before packaging and retry.",
      });
    }
    if (
      options.runtimeConfig?.envFilePath !== undefined &&
      (options.runtimeConfig.envFileIdentity === undefined ||
        (options.runtimeConfig.inputIdentity === undefined &&
          options.runtimeConfig.readInputIdentity === undefined))
    ) {
      throw new EvePackagingError({
        code: "SECRET_EXCLUSION_FAILED",
        subject: "runtime configuration identity",
        reason: "An explicit environment file was supplied without a deployment-safety input identity.",
        remediation: "Pass the validated redacted environment identity from deployment-safety before packaging.",
      });
    }
    const runtimeVariableNames = options.runtimeConfig?.variableNames ?? [];
    if (
      runtimeVariableNames.some((name) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)
      ) ||
      new Set(runtimeVariableNames).size !== runtimeVariableNames.length
    ) {
      throw new EvePackagingError({
        code: "SECRET_EXCLUSION_FAILED",
        subject: "runtime variable names",
        reason: "The runtime-config seam returned an invalid or duplicate variable name.",
        remediation: "Return only validated non-secret environment variable names and retry.",
      });
    }
    initialRuntimeInputIdentity = await currentInputIdentity(options.runtimeConfig);
    if (
      options.runtimeConfig?.envFilePath !== undefined &&
      initialRuntimeInputIdentity === undefined
    ) {
      throw new EvePackagingError({
        code: "SECRET_EXCLUSION_FAILED",
        subject: "runtime configuration identity",
        reason: "The explicit environment file identity was unavailable.",
        remediation: "Revalidate the redacted environment input through deployment-safety before packaging.",
      });
    }
    const artifactRoot = resolve(options.artifactRoot);
    initialInputs = await captureInputs(
      roots.canonicalRoot,
      options.runtimeConfig,
      artifactRoot,
      initialRuntimeInputIdentity,
      roots.requestedRoot,
    );
    contract = validateProjectContract(initialInputs);
  } catch (error: unknown) {
    if (error instanceof EvePackagingError) return blockedResult(error);
    return blockedResult(new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "project",
      reason: "The Eve project could not be inspected safely.",
      remediation: "Retry with a readable canonical project root.",
    }));
  }

  let generationRoot: string;
  try {
    generationRoot = await createGenerationRoot(
      options.artifactRoot,
      roots.canonicalRoot,
    );
  } catch (error: unknown) {
    if (error instanceof EvePackagingError) return blockedResult(error);
    return blockedResult(new EvePackagingError({
      code: "ROOT_INVALID",
      subject: "artifactRoot",
      reason: "The Eden-owned generation directory could not be prepared safely.",
      remediation: "Use a new writable generation directory.",
    }));
  }

  const snapshotRoot = join(generationRoot, "container/snapshot");
  const inputManifestPath = join(generationRoot, "input-manifest.json");
  const dockerfilePath = join(generationRoot, "container/Dockerfile");
  const writtenPaths = [
    generationRoot,
    inputManifestPath,
    snapshotRoot,
  ];
  const runtimeVariableNames = [...(options.runtimeConfig?.variableNames ?? [])]
    .sort();
  let buildResult: EveProjectBuilderResult | undefined;
  const inputManifest: EveProjectInputManifest = {
    version: 1,
    requestedRoot: roots.requestedRoot,
    canonicalRoot: roots.canonicalRoot,
    projectId: contract.projectId,
    packageManager: contract.packageManager,
    packageManagerVersion: contract.packageManagerVersion,
    packageJsonSha256: contract.packageJsonSha256,
    lockfileSha256: contract.lockfileSha256,
    sourceDigest: initialInputs.sourceDigest,
    files: initialInputs.files.map((file) => ({
      relativePath: file.relativePath,
      sha256: file.sha256,
      byteLength: file.byteLength,
      mode: file.mode,
    })),
    excludedRelativePaths: initialInputs.excludedRelativePaths,
    ...(initialRuntimeInputIdentity === undefined
      ? {}
      : { runtimeConfigInputIdentity: initialRuntimeInputIdentity }),
    runtimeVariableNames,
  };
  const discardBuiltCandidate = async (): Promise<EvePackagingError | undefined> => {
    if (buildResult === undefined || options.builder.discard === undefined) {
      return undefined;
    }
    try {
      await options.builder.discard(buildResult);
    } catch {
      return new EvePackagingError({
        code: "CLEANUP_UNVERIFIED",
        subject: "candidate image",
        reason: "The failed Eve candidate could not be removed with exact ownership proof.",
        remediation: "Inspect the recorded candidate image identity before retrying; no broad Docker cleanup was attempted.",
      });
    }
    buildResult = undefined;
    return undefined;
  };
  try {
    await mkdir(dirname(inputManifestPath), { recursive: true });
    await mkdir(snapshotRoot, { recursive: true });
    await writeJson(inputManifestPath, inputManifest);
    await copySnapshot(snapshotRoot, initialInputs);
    const afterCopyRace = await sourceRaceErrorIfChanged(
      roots.canonicalRoot,
      initialInputs,
      initialRuntimeInputIdentity,
      options.runtimeConfig,
      resolve(options.artifactRoot),
      roots.requestedRoot,
    );
    if (afterCopyRace !== undefined) return blockedResult(afterCopyRace, { writtenPaths });
    const sandboxProvider = await checkEveSandboxProvider(snapshotRoot, options.allowDockerSandbox);
    if (sandboxProvider !== undefined) throw sandboxProvider;
    dockerSandbox = options.allowDockerSandbox === true && await selectsDockerSandbox(snapshotRoot);

    const nodeImage = options.nodeImage ?? options.builder.nodeImage;
    let actualDockerfilePath: string | undefined;
    if (nodeImage !== undefined) {
      await writeDockerBuildFiles({
        snapshotRoot,
        dockerfilePath,
        nodeImage,
        dockerSandbox,
        packageManager: contract.packageManager,
        lockfilePath: contract.lockfilePath,
        packageManagerVersion: contract.packageManagerVersion,
        lockfileSha256: contract.lockfileSha256,
      });
      actualDockerfilePath = dockerfilePath;
      writtenPaths.push(dockerfilePath, join(snapshotRoot, ".dockerignore"));
    }

    buildResult = await options.builder.build({
      generationRoot,
      snapshotRoot,
      inputManifestPath,
      dockerfilePath: actualDockerfilePath,
      packageManagerVersion: contract.packageManagerVersion,
      installCommand: contract.installCommand,
      buildCommand: BUILD_COMMAND,
      platform: "linux/amd64",
      sourceDigest: initialInputs.sourceDigest,
      buildContext: "immutable-snapshot",
    });
    if (
      buildResult.imageId !== undefined &&
      buildResult.imagePlatform !== "linux/amd64"
    ) {
      throw new EvePackagingError({
        code: "DOCKER_PLATFORM_BLOCKED",
        subject: "linux/amd64 image",
        reason: "The builder returned an image without verified linux/amd64 metadata.",
        remediation: "Inspect the final image and return its verified Linux/amd64 identity.",
      });
    }
    try {
      await verifySnapshotInputs(snapshotRoot, initialInputs);
    } catch (error: unknown) {
      const cleanupError = await discardBuiltCandidate();
      if (cleanupError !== undefined) return blockedResult(cleanupError, { writtenPaths });
      if (error instanceof EvePackagingError) {
        return blockedResult(error, { writtenPaths });
      }
      throw error;
    }

    const afterBuildRace = await sourceRaceErrorIfChanged(
      roots.canonicalRoot,
      initialInputs,
      initialRuntimeInputIdentity,
      options.runtimeConfig,
      resolve(options.artifactRoot),
      roots.requestedRoot,
    );
    if (afterBuildRace !== undefined) {
      const cleanupError = await discardBuiltCandidate();
      return blockedResult(cleanupError ?? afterBuildRace, { writtenPaths });
    }

    const snapshotLockfile = await readStableFile(
      join(snapshotRoot, contract.lockfilePath),
      snapshotRoot,
    );
    if (
      snapshotLockfile.sha256 !== contract.lockfileSha256 ||
      !snapshotLockfile.bytes.equals(contract.lockfileBytes)
    ) {
      const dependencyError = new EvePackagingError({
        code: "DEPENDENCY_AMBIGUITY",
        subject: contract.lockfilePath,
        reason: "The frozen install changed the captured lockfile bytes.",
        remediation: "Use the selected exact package manager with its frozen install command.",
      });
      const cleanupError = await discardBuiltCandidate();
      return blockedResult(cleanupError ?? dependencyError, { writtenPaths });
    }

    const eve = await resolveProjectLocalEve(snapshotRoot);
    const versionError = unsupportedEveVersion(eve.version);
    if (versionError !== undefined) throw new EvePackagingError({
      code: versionError.code, subject: "eve", reason: versionError.message,
      remediation: versionError.remediation,
    });
    const sandboxProviderAfterBuild = await checkEveSandboxProvider(snapshotRoot, options.allowDockerSandbox);
    if (sandboxProviderAfterBuild !== undefined) throw sandboxProviderAfterBuild;
    const output = await scanGeneratedOutput(snapshotRoot);
    const sandboxCache = await scanGeneratedSandboxCache(snapshotRoot, dockerSandbox);
    const preparedTemplate = dockerSandbox
      ? await checkPreparedDockerTemplate(snapshotRoot, eve.version)
      : await checkPreparedJustBashTemplate(snapshotRoot, eve.version);
    if (preparedTemplate !== undefined) throw preparedTemplate;
    await assertGeneratedTreesExcludeSecrets(snapshotRoot);
    const snapshotSourceDigest = await snapshotDigest(snapshotRoot);
    const runtimeManifestPath = join(generationRoot, "runtime-manifest.json");
    await writeJson(runtimeManifestPath, {
      version: 1,
      generationId: basename(generationRoot),
      packageManager: contract.packageManager,
      packageManagerVersion: contract.packageManagerVersion,
      installCommand: contract.installCommand,
      buildCommand: BUILD_COMMAND,
      startCommand: START_COMMAND,
      sourceDigest: initialInputs.sourceDigest,
      snapshotDigest: snapshotSourceDigest,
      generatedOutput: output,
      sandboxCache,
      artifactPath: EVE_ENTRYPOINT,
      platform: "linux/amd64",
      runtimeVariableNames,
    });
    writtenPaths.push(runtimeManifestPath);

    let image: EveProjectImage | null = null;
    if (buildResult.imageId !== undefined) {
      image = {
        dockerfilePath: actualDockerfilePath ?? null,
        platform: "linux/amd64",
        builderImage: nodeImage === undefined
          ? null
          : `${nodeImage.reference}@${nodeImage.digest}`,
        runtimeImage: nodeImage === undefined
          ? null
          : `${nodeImage.reference}@${nodeImage.digest}`,
        imageId: buildResult.imageId,
        imageReference: buildResult.imageReference ?? null,
        imageDigest: buildResult.imageDigest ?? buildResult.imageId,
        launchCommand: START_COMMAND,
        workingDirectory: "/app",
        hostEnvironment: HOST_ENVIRONMENT,
        generatedOutput: output,
      };
    }
    const snapshot: EveProjectSnapshot = {
      generationId: basename(generationRoot),
      path: snapshotRoot,
      sha256: snapshotSourceDigest,
      includedFileCount: initialInputs.files.length,
      excludedCategories: [...new Set(
        initialInputs.excludedRelativePaths.map((path) =>
          isPathExcluded(path, undefined).category ?? "generated-state"
        ),
      )].sort(),
      sourceRaceChecked: true,
    };
    if (
      buildResult.imageId !== undefined &&
      !IMAGE_ID_PATTERN.test(buildResult.imageId)
    ) {
      const imageError = new EvePackagingError({
        code: "DOCKER_PLATFORM_BLOCKED",
        subject: "linux/amd64 image",
        reason: "The local Eve image metadata was present but did not include a verified Linux/amd64 identity.",
        remediation: "Inspect the image identity or return the build candidate to the image-runtime worker.",
      });
      const cleanupError = await discardBuiltCandidate();
      return blockedResult(cleanupError ?? imageError, { writtenPaths });
    }
    const project = {
      requestedRoot: roots.requestedRoot,
      canonicalRoot: roots.canonicalRoot,
      projectId: contract.projectId,
      packageJson: {
        path: "package.json" as const,
        sha256: contract.packageJsonSha256,
      },
      lockfile: {
        path: contract.lockfilePath,
        sha256: contract.lockfileSha256,
      },
      sourceDigest: initialInputs.sourceDigest,
      inputManifestPath,
    };
    const candidate: EveProjectBuildCandidate = {
      generationId: basename(generationRoot),
      generationRoot,
      snapshotRoot,
      inputManifestPath,
      packageManager: contract.packageManager,
      packageManagerVersion: contract.packageManagerVersion,
      installCommand: contract.installCommand,
      buildCommand: BUILD_COMMAND,
      eveExecutable: "node_modules/.bin/eve",
      eveVersion: eve.version,
      packageJsonSha256: contract.packageJsonSha256,
      lockfileSha256: contract.lockfileSha256,
      sourceDigest: initialInputs.sourceDigest,
      snapshotDigest: snapshotSourceDigest,
      generatedOutput: output,
      sandboxCache,
      ...(initialRuntimeInputIdentity === undefined
        ? {}
        : { runtimeConfigInputIdentity: initialRuntimeInputIdentity }),
      runtimeVariableNames,
      ...(dockerSandbox ? { dockerSandbox: true as const } : {}),
    };
    const handoffRace = await sourceRaceErrorIfChanged(
      roots.canonicalRoot,
      initialInputs,
      initialRuntimeInputIdentity,
      options.runtimeConfig,
      resolve(options.artifactRoot),
      roots.requestedRoot,
    );
    if (handoffRace !== undefined) {
      const cleanupError = await discardBuiltCandidate();
      return blockedResult(cleanupError ?? handoffRace, { writtenPaths });
    }
    return {
      schemaVersion: 1,
      worker: "eve-packaging-worker",
      operation: "local-package",
      status: "ready",
      returnCode: "EVE_PACKAGE_READY",
      deployable: true,
      project,
      snapshot,
      toolchain: {
        nodeVersion: "24.17.0",
        packageManager: contract.packageManager,
        packageManagerVersion: contract.packageManagerVersion,
        installCommand: contract.installCommand,
        buildCommand: BUILD_COMMAND,
        startCommand: START_COMMAND,
        eveExecutable: eve.path as "node_modules/.bin/eve",
        eveVersion: eve.version,
        lockfileUnchanged: true,
        nativeBuildPlatform: "linux/amd64",
      },
      image,
      candidate,
      secrets: {
        runtimeVariableNames,
        valuesRecorded: false,
        excludedFromSnapshot: true,
        excludedFromBuildEnvironment: true,
        excludedFromDockerContext: true,
        excludedFromImage: true,
        excludedFromHistory: true,
        excludedFromManifestsAndLogs: true,
        redactionRegisteredBeforeChildren:
          options.runtimeConfig?.redactionRegistered ?? false,
      },
      checks: [
        {
          id: "VAL-CLI-004",
          status: "pass",
          subject: "project-root",
          reason: "The explicit project root is canonical and readable.",
          remediation: null,
        },
        {
          id: "VAL-BUILD-001",
          status: "pass",
          subject: "package-manager",
          reason: "The selected package manager and one matching regular root lockfile were verified.",
          remediation: null,
        },
        {
          id: "VAL-BUILD-002",
          status: "pass",
          subject: "frozen-install",
          reason: "The isolated builder was given the exact frozen install command.",
          remediation: null,
        },
        {
          id: "VAL-BUILD-003",
          status: "pass",
          subject: "immutable-snapshot",
          reason: "The build consumed one Eden-owned snapshot and source races were checked.",
          remediation: null,
        },
        {
          id: "VAL-BUILD-004",
          status: "pass",
          subject: "project-local-eve",
          reason: "The resolved Eve executable is inside the isolated project dependency tree.",
          remediation: null,
        },
      ],
      candidateImageId: buildResult.imageId ?? null,
      candidateImageRetainedLocally: buildResult.imageId !== undefined,
      writtenPaths,
      error: null,
    };
  } catch (error: unknown) {
    const cleanupError = await discardBuiltCandidate();
    if (cleanupError !== undefined) {
      return blockedResult(cleanupError, { writtenPaths });
    }
    if (error instanceof EvePackagingError) {
      return blockedResult(error, { writtenPaths });
    }
    return blockedResult(new EvePackagingError({
      code: "EVE_BUILD_FAILED",
      subject: "eve build",
      reason: "The project-local Eve build did not complete successfully.",
      remediation: "Inspect the project-local Eve build in the isolated builder and retry after fixing it.",
    }), { writtenPaths });
  }
}

export async function revalidateEveProjectCandidateInputs(
  candidate: EveProjectBuildCandidate,
  runtimeConfig?: EveRuntimeConfigExclusion,
): Promise<void> {
  const fail = (): never => {
    throw new EvePackagingError({
      code: "SOURCE_RACE",
      subject: "project inputs",
      reason:
        "The selected Eve source, lockfile, configuration, or explicit environment identity changed after the candidate was built.",
      remediation:
        "Discard the stale candidate and retry only after all selected inputs are quiescent.",
    });
  };
  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse(
      await readFile(candidate.inputManifestPath, "utf8"),
    ) as unknown;
  } catch {
    fail();
  }
  if (
    typeof manifestValue !== "object" ||
    manifestValue === null ||
    Array.isArray(manifestValue)
  ) {
    fail();
  }
  const manifest = manifestValue as {
    readonly requestedRoot?: unknown;
    readonly canonicalRoot?: unknown;
    readonly sourceDigest?: unknown;
    readonly packageJsonSha256?: unknown;
    readonly lockfileSha256?: unknown;
    readonly runtimeConfigInputIdentity?: unknown;
  };
  if (
    typeof manifest.requestedRoot !== "string" ||
    typeof manifest.canonicalRoot !== "string" ||
    typeof manifest.sourceDigest !== "string" ||
    typeof manifest.packageJsonSha256 !== "string" ||
    typeof manifest.lockfileSha256 !== "string"
  ) {
    fail();
  }
  const requestedRoot = manifest.requestedRoot as string;
  const canonicalRoot = manifest.canonicalRoot as string;
  const sourceDigest = manifest.sourceDigest as string;
  const packageJsonSha256 = manifest.packageJsonSha256 as string;
  const lockfileSha256 = manifest.lockfileSha256 as string;
  const requestedDetails = await lstat(requestedRoot).catch(() => undefined);
  const requestedCanonical = await realpath(requestedRoot).catch(() => undefined);
  if (
    requestedDetails === undefined ||
    !requestedDetails.isDirectory() ||
    requestedDetails.isSymbolicLink() ||
    requestedCanonical !== canonicalRoot
  ) {
    fail();
  }
  const latestIdentity = await currentInputIdentity(runtimeConfig).catch(() =>
    undefined
  );
  const expectedIdentity = candidate.runtimeConfigInputIdentity;
  if (
    latestIdentity !== expectedIdentity ||
    (typeof manifest.runtimeConfigInputIdentity === "string" &&
      latestIdentity !== manifest.runtimeConfigInputIdentity)
  ) {
    fail();
  }
  let latest: CapturedInputs | undefined;
  try {
    latest = await captureInputs(
      canonicalRoot,
      runtimeConfig,
      resolve(candidate.generationRoot),
      latestIdentity,
      requestedRoot,
    );
  } catch {
    fail();
  }
  const observedLatest = latest ?? fail();
  const packageFile = observedLatest.files.find((file) => file.relativePath === "package.json");
  const lockfile = observedLatest.files.find((file) =>
    file.relativePath === (candidate.packageManager === "npm" ? "package-lock.json" : "pnpm-lock.yaml")
  );
  if (
    packageFile === undefined ||
    lockfile === undefined ||
    packageFile.sha256 !== candidate.packageJsonSha256 ||
    packageFile.sha256 !== packageJsonSha256 ||
    lockfile.sha256 !== candidate.lockfileSha256 ||
    lockfile.sha256 !== lockfileSha256 ||
    observedLatest.sourceDigest !== candidate.sourceDigest ||
    observedLatest.sourceDigest !== sourceDigest
  ) {
    fail();
  }
  let latestSnapshotDigest: string | undefined;
  try {
    latestSnapshotDigest = await snapshotDigest(candidate.snapshotRoot);
  } catch {
    fail();
  }
  if (
    latestSnapshotDigest === undefined ||
    latestSnapshotDigest !== candidate.snapshotDigest
  ) {
    fail();
  }
}

/**
 * `--load` when Buildx runs `docker build`. A docker-container builder keeps
 * the image in its own cache unless the build asks to load it into Docker;
 * the classic builder loads it either way. The legacy builder, which runs
 * when Buildx is not installed, always loads the image and rejects the flag.
 */
export async function dockerBuildLoadArgs(
  dockerCommand: string,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
  },
): Promise<readonly string[]> {
  return execFileAsync(dockerCommand, ["buildx", "version"], options).then(
    () => ["--load"],
    () => [],
  );
}

export async function eveDockerBuildArgs(
  dockerCommand: string,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
  },
  hostArgs: readonly string[],
): Promise<readonly string[]> {
  if (hostArgs.length === 0) {
    return ["build", ...await dockerBuildLoadArgs(dockerCommand, options)];
  }
  const pinnedOptions = { ...options, timeout: 10_000 };
  const stdout = await execFileAsync(
    dockerCommand, [...hostArgs, "buildx", "inspect", "default"], pinnedOptions,
  ).then((result) => result.stdout, () => "");
  const endpoint = await execFileAsync(dockerCommand, [
    ...hostArgs, "context", "inspect", "default", "--format", '{{ (index .Endpoints "docker").Host }}',
  ], pinnedOptions).then((result) => result.stdout.trim(), () => "");
  if (endpoint !== hostArgs[1] || !/^Driver:[ \t]+docker[ \t]*$/mu.test(stdout) ||
      stdout.match(/^Endpoint:[ \t]+.+$/gmu)?.length !== 1 ||
      !/^Endpoint:[ \t]+default[ \t]*$/mu.test(stdout)) {
    throw new EvePackagingError({
      code: "DOCKER_PLATFORM_BLOCKED",
      subject: "Docker builder",
      reason: "The default Buildx driver could not be proved to use the selected Docker engine.",
      remediation: "Use the local engine's Docker driver and rerun preflight.",
    });
  }
  return ["buildx", "build", "--builder", "default", "--load",
    ...DOCKER_PROXY_NAMES.flatMap((name) => ["--build-arg", `${name}=`])];
}

interface ScopedPackagingContainer {
  readonly name: string;
  readonly imageId: string;
  readonly labels: Readonly<Record<string, string>>;
}

const FULL_CONTAINER_ID = /^[a-f0-9]{64}$/u;

async function inspectScopedEveDockerContainer(
  docker: (args: readonly string[]) => Promise<{ readonly stdout: string }>,
  expected: ScopedPackagingContainer,
  reference: string,
): Promise<string | undefined> {
  const result = await docker([
    "container", "inspect", "--format",
    "[{{json .Id}},{{json .Name}},{{json .Image}},{{json .Config.Labels}},{{json .State.Status}},{{json .State.Running}}]",
    reference,
  ]).catch((error: unknown) => {
    if (dockerInspectAbsent(error, "container", reference)) return undefined;
    throw error;
  });
  if (result === undefined) return undefined;
  const container: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(container) || container.length !== 6) throw new Error("Unreadable container identity.");
  const [id, name, image, labels, status, running] = container as readonly unknown[];
  if (
    typeof id !== "string" || !FULL_CONTAINER_ID.test(id) || name !== `/${expected.name}` || image !== expected.imageId ||
    typeof labels !== "object" || labels === null || Array.isArray(labels) ||
    !Object.entries(expected.labels).every(([key, value]) => (labels as Record<string, unknown>)[key] === value) ||
    (status !== "created" && status !== "exited") || running !== false
  ) throw new Error("The exact stopped packaging container could not be proved.");
  return id;
}

async function removeScopedEveDockerContainer(
  docker: (args: readonly string[]) => Promise<{ readonly stdout: string }>,
  expected: ScopedPackagingContainer,
  confirmedId: string | undefined,
): Promise<string | undefined> {
  try {
    const byName = await inspectScopedEveDockerContainer(docker, expected, expected.name);
    if (byName === undefined) {
      return confirmedId !== undefined && await inspectScopedEveDockerContainer(docker, expected, confirmedId) === undefined
        ? confirmedId : undefined;
    }
    if ((confirmedId !== undefined && byName !== confirmedId) ||
        await inspectScopedEveDockerContainer(docker, expected, byName) !== byName) return undefined;
    await docker(["rm", byName]).catch(() => undefined);
    return await inspectScopedEveDockerContainer(docker, expected, byName) === undefined &&
      await inspectScopedEveDockerContainer(docker, expected, expected.name) === undefined ? byName : undefined;
  } catch {
    return undefined;
  }
}

export async function removeScopedEveDockerImage(
  docker: (args: readonly string[]) => Promise<{ readonly stdout: string }>,
  imageId: string,
  label: string,
  expectedValue: string,
): Promise<boolean> {
  if (!IMAGE_ID_PATTERN.test(imageId)) return false;
  const inspect = async () => {
    try {
      const { stdout } = await docker([
        "image", "inspect", imageId, "--format",
        "[{{json .Id}},{{json .Config.Labels}},{{json .RepoTags}},{{json .RepoDigests}}]",
      ]);
      const image: unknown = JSON.parse(stdout);
      if (!Array.isArray(image) || image.length !== 4) throw new Error("Unreadable image identity.");
      return image as readonly unknown[];
    } catch (error: unknown) {
      if (dockerInspectAbsent(error, "image", imageId)) return undefined;
      throw error;
    }
  };
  const unreferenced = (value: unknown) => value === null || (Array.isArray(value) && value.length === 0);
  const owned = ([id, labels, tags, digests]: readonly unknown[]) =>
    id === imageId && typeof labels === "object" && labels !== null &&
    (labels as Record<string, unknown>)[label] === expectedValue &&
    unreferenced(tags) && unreferenced(digests);
  try {
    const image = await inspect();
    if (image === undefined) return true;
    if (!owned(image)) return false;
    const consumers = await docker([
      "container", "ls", "--all", "--no-trunc", "--filter", `ancestor=${imageId}`, "--format", "{{.ID}}",
    ]);
    if (consumers.stdout.trim().length > 0) return false;
    const fresh = await inspect();
    if (fresh === undefined || !owned(fresh)) return false;
    await docker(["image", "rm", "--no-prune", imageId]).catch(() => undefined);
    return await inspect() === undefined;
  } catch {
    return false;
  }
}

async function dockerIdentityAbsent(
  run: () => Promise<{ readonly stdout: string }>,
): Promise<boolean> {
  try {
    const result = await run();
    return result.stdout.trim().length === 0;
  } catch (error: unknown) {
    const stderr = typeof error === "object" &&
        error !== null &&
        "stderr" in error &&
        typeof (error as { readonly stderr?: unknown }).stderr === "string"
      ? (error as { readonly stderr: string }).stderr
      : "";
    return /(?:no such|not found|does not exist)/iu.test(stderr);
  }
}

export function createDockerEveProjectBuilder(options: {
  readonly nodeImage: EveNodeImage;
  readonly dockerCommand?: string;
  readonly scope?: {
    readonly socket: string;
    readonly engineId: string;
    readonly assertPinned: () => Promise<void>;
    readonly writer: Pick<EveGenerationStateWriter, "writeEvidence">;
  };
}): EveProjectBuilder {
  const dockerCommand = options.dockerCommand ?? "docker";
  const scope = options.scope;
  const hostArgs = scope === undefined ? [] : eveDockerHostArgs(scope.socket);
  const dockerEnvironment = hostArgs.length === 0 ? safeDockerEnvironment : pinnedEveDockerEnvironment;
  const imageLabel = "eden.eve.packaging-generation";
  const ownedImages = new Map<string, string>();
  return {
    nodeImage: options.nodeImage,
    async build(request) {
      if (request.dockerfilePath === undefined) {
        throw new EvePackagingError({
          code: "DOCKER_PLATFORM_BLOCKED",
          subject: "Dockerfile",
          reason: "The isolated Docker builder requires a generated pinned Dockerfile.",
          remediation: "Supply a verified Node 24 image and use the generated packaging context.",
        });
      }
      const imageIdFile = join(request.generationRoot, "image-id");
      const safeEnv = dockerEnvironment();
      const dockerOptions = { env: safeEnv, cwd: request.generationRoot };
      const docker = async (args: readonly string[], maxBuffer?: number) => {
        if (scope !== undefined) await scope.assertPinned();
        return execFileAsync(
          dockerCommand, [...hostArgs, ...args],
          maxBuffer === undefined ? dockerOptions : { ...dockerOptions, maxBuffer },
        );
      };
      const generation = hostArgs.length === 0 ? undefined : `${basename(request.generationRoot)}-${randomUUID()}`;
      let containerId: string | undefined;
      let submittedContainer: ScopedPackagingContainer | undefined;
      let scopedContainerCleanup: boolean | undefined;
      let imageBuilt = false;
      let retainImage = false;
      let builtImageId: string | undefined;
      const packagingReceipt = async (expected: ScopedPackagingContainer, status: "intent" | "created" | "removed", id?: string) =>
        scope?.writer.writeEvidence(`packaging-container-${status}.json`, `${JSON.stringify({
          schemaVersion: 1, target: "docker", engineId: scope.engineId, kind: "container", status,
          ...expected, ...(id === undefined ? {} : { id }),
        }, null, 2)}\n`);
      const cleanupOwnedResources = async (): Promise<boolean> => {
        let cleanupFailed = false;
        if (submittedContainer !== undefined) {
          if (scopedContainerCleanup === undefined) {
            const id = await removeScopedEveDockerContainer(docker, submittedContainer, containerId);
            scopedContainerCleanup = id !== undefined &&
              await packagingReceipt(submittedContainer, "removed", id).then(() => true, () => false);
          }
          cleanupFailed = !scopedContainerCleanup;
        } else if (containerId !== undefined) {
          const id = containerId;
          await docker(["rm", "--force", id]).catch(() => {
            cleanupFailed = true;
          });
          const containerAbsent = await dockerIdentityAbsent(
            () => docker(["container", "inspect", id, "--format", "{{.Id}}"]),
          );
          if (!containerAbsent) {
            cleanupFailed = true;
          }
        }
        if (imageBuilt && !retainImage && builtImageId === undefined) {
          cleanupFailed = true;
        } else if (imageBuilt && !retainImage && builtImageId !== undefined) {
          const id = builtImageId;
          if (generation === undefined) {
            await docker(["image", "rm", "--force", id]).catch(() => {
              cleanupFailed = true;
            });
            const imageAbsent = await dockerIdentityAbsent(
              () => docker(["image", "inspect", id, "--format", "{{.Id}}"]),
            );
            if (!imageAbsent) cleanupFailed = true;
          } else if (!(await removeScopedEveDockerImage(docker, id, imageLabel, generation))) {
            cleanupFailed = true;
          }
        }
        return cleanupFailed;
      };
      try {
        await docker(["version", "--format", "{{.Server.Version}}"]);
        await docker(
          [
            ...await eveDockerBuildArgs(dockerCommand, dockerOptions, hostArgs),
            "--platform=linux/amd64",
            "--file",
            request.dockerfilePath,
            "--iidfile",
            imageIdFile,
            ...(generation === undefined ? [] : ["--label", `${imageLabel}=${generation}`]),
            request.snapshotRoot,
          ],
          1024 * 1024,
        );
        imageBuilt = true;
        builtImageId = (await readFile(imageIdFile, "utf8")).trim();
        if (!IMAGE_ID_PATTERN.test(builtImageId)) {
          throw new EvePackagingError({
            code: "DOCKER_PLATFORM_BLOCKED",
            subject: "image identity",
            reason: "Docker did not return a verifiable immutable image identity.",
            remediation: "Use a BuildKit Docker/OrbStack builder that supports an iidfile.",
          });
        }
        const imageDetails = await docker(
          [
            "image",
            "inspect",
            builtImageId,
            "--format",
            "{{.Id}} {{.Os}} {{.Architecture}}",
          ],
        );
        const [imageId, os, architecture] = imageDetails.stdout.trim().split(/\s+/u);
        if (
          imageId === undefined ||
          imageId !== builtImageId ||
          os !== "linux" ||
          architecture !== "amd64"
        ) {
          throw new EvePackagingError({
            code: "DOCKER_PLATFORM_BLOCKED",
            subject: "linux/amd64 image",
            reason: "The built Eve image did not report the required Linux/amd64 platform.",
            remediation: "Use a Docker/OrbStack builder that can produce and run linux/amd64 images.",
          });
        }
        if (generation === undefined) {
          containerId = (await docker(["create", builtImageId])).stdout.trim();
        } else {
          const nonce = randomUUID();
          const expected = {
            name: `eden-eve-packaging-${nonce}`, imageId: builtImageId,
            labels: { [imageLabel]: generation, "eden.eve.packaging-container-nonce": nonce },
          };
          await packagingReceipt(expected, "intent");
          if (await inspectScopedEveDockerContainer(docker, expected, expected.name) !== undefined) {
            throw new Error("The packaging container name was already taken.");
          }
          submittedContainer = expected;
          const createdId = (await docker([
            "create", "--name", expected.name, ...eveDockerProxyOptOut,
            ...Object.entries(expected.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
            builtImageId,
          ])).stdout.trim();
          if (FULL_CONTAINER_ID.test(createdId) &&
              await inspectScopedEveDockerContainer(docker, expected, expected.name) === createdId &&
              await inspectScopedEveDockerContainer(docker, expected, createdId) === createdId) {
            containerId = createdId;
            await packagingReceipt(expected, "created", createdId);
          }
        }
        if (containerId === undefined || !/^[a-f0-9]+$/u.test(containerId)) {
          throw new EvePackagingError({
            code: "DOCKER_PLATFORM_BLOCKED",
            subject: "build container",
            reason: "The isolated Eve build container identity could not be verified.",
            remediation: "Retry with a Docker daemon that returns a stable container identity.",
          });
        }
        await docker(["cp", `${containerId}:/app/.output`, join(request.snapshotRoot, ".output")]);
        await docker(["cp", `${containerId}:/app/node_modules`, join(request.snapshotRoot, "node_modules")]);
        // The builder stage's `eve build` prewarm writes the just-bash sandbox
        // template under its workdir; the runtime stage copies it to
        // /app/.eve/sandbox-cache (the mkdir in the Dockerfile guarantees the
        // path exists). Extract exactly that subtree so runtime sandboxes can
        // resolve their template; never the rest of `.eve` (sessions, locks,
        // builds). Treated as absent when the container has no such path.
        const sandboxCacheTarget = join(request.snapshotRoot, EVE_SANDBOX_CACHE_ROOT);
        await ensureSnapshotDirectory(request.snapshotRoot, dirname(sandboxCacheTarget));
        try {
          await docker(["cp", `${containerId}:/app/${EVE_SANDBOX_CACHE_ROOT}`, sandboxCacheTarget]);
        } catch (error: unknown) {
          const stderr = typeof error === "object" &&
              error !== null &&
              "stderr" in error &&
              typeof error.stderr === "string"
            ? error.stderr
            : "";
          if (
            !/(?:could not find|no such|not found|does not exist)/iu.test(stderr)
          ) {
            throw error;
          }
          // Absent: remove the `.eve` parent this extraction created.
          await rm(dirname(sandboxCacheTarget), { recursive: true, force: true }).catch(
            () => undefined,
          );
        }
        const result: EveProjectBuilderResult = {
          imageId: builtImageId,
          imagePlatform: "linux/amd64",
          imageReference: builtImageId,
          imageDigest: builtImageId,
        };
        retainImage = true;
        if (await cleanupOwnedResources()) {
          if (generation !== undefined) retainImage = false;
          throw new EvePackagingError({
            code: "CLEANUP_UNVERIFIED",
            subject: "Docker build resources",
            reason: "Owned Docker cleanup could not be verified after the Eve build attempt.",
            remediation: scope === undefined
              ? "Inspect only the recorded container identity before retrying; no broad Docker cleanup was attempted."
              : "Inspect the exact name, image and nonce in packaging-container-intent.json under the target's preparations directory before retrying.",
          });
        }
        if (generation !== undefined) ownedImages.set(builtImageId, generation);
        return result;
      } catch (error: unknown) {
        if (await cleanupOwnedResources()) {
          throw new EvePackagingError({
            code: "CLEANUP_UNVERIFIED",
            subject: "Docker build resources",
            reason: "Owned Docker cleanup could not be verified after the Eve build attempt.",
            remediation: scope === undefined
              ? "Inspect only the recorded image and container identities before retrying; no broad Docker cleanup was attempted."
              : "Inspect the exact name, image and nonce in packaging-container-intent.json under the target's preparations directory before retrying.",
          });
        }
        if (error instanceof EvePackagingError) throw error;
        throw classifyDockerBuildFailure(error);
      }
    },
    async discard(result) {
      const imageReference = result.imageReference;
      if (imageReference === undefined) return;
      const safeEnv = dockerEnvironment();
      if (hostArgs.length > 0) {
        const generation = ownedImages.get(imageReference);
        const discarded = generation !== undefined && result.imageId === imageReference &&
          await removeScopedEveDockerImage(
            async (args) => {
              if (scope !== undefined) await scope.assertPinned();
              return execFileAsync(dockerCommand, [...hostArgs, ...args], { env: safeEnv, timeout: 10_000 });
            },
            imageReference, imageLabel, generation,
          );
        if (!discarded) {
          throw new EvePackagingError({
            code: "CLEANUP_UNVERIFIED",
            subject: "Docker build image",
            reason: "The intermediate image was not proved to be an unused, untagged image owned by this build.",
            remediation: "Inspect only the exact intermediate image ID; no force or broad Docker cleanup was attempted.",
          });
        }
        ownedImages.delete(imageReference);
        return;
      }
      await execFileAsync(
        dockerCommand,
        [...hostArgs, "image", "rm", "--force", imageReference],
        { env: safeEnv },
      );
      const remainingImage = await execFileAsync(
        dockerCommand,
        [...hostArgs, "image", "inspect", imageReference, "--format", "{{.Id}}"],
        { env: safeEnv },
      ).catch(() => undefined);
      if (remainingImage !== undefined && remainingImage.stdout.trim().length > 0) {
        throw new EvePackagingError({
          code: "CLEANUP_UNVERIFIED",
          subject: imageReference,
          reason: "The failed Eve image remained after exact cleanup.",
          remediation: "Inspect the exact image identity manually; do not run broad Docker cleanup.",
        });
      }
    },
  };
}

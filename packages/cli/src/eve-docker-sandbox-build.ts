import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, posix, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { EveCliTarget } from "./eve.js";
import { DOCKER_SANDBOX_CANARY_METADATA, readDockerSandboxCanaryBuild, type DockerSandboxCanaryBuild } from "./eve-docker-sandbox-canary.js";

export const DOCKER_SANDBOX_PACKAGE = "@moinulmoin/eden-sandbox-docker";
export const DOCKER_SANDBOX_POLICY_CODE = "EVE_DOCKER_SANDBOX_POLICY";
export const DOCKER_SANDBOX_REMEDIATION = "Restore the literal Eden Docker sandbox module and exact published production dependency. Regenerate the lockfile with Eve 1.7.0 and Postgres World 5.5.2, then rerun the internal Docker snapshot build.";

const PROVIDER = "eden-docker";
export const DOCKER_SANDBOX_EVE_VERSION = "1.7.0";
const WORLD_PACKAGE = "@workflow/world-postgres";
const WORLD_VERSION = "5.5.2";
const COMPILE = ".output/.eve/compile";
const CACHE = ".eve/sandbox-cache";
const TEMPLATE_KEY = /^[0-9a-f]{64}$/u;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_SEED_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const EXACT_RELEASE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const INTEGRITY = /^sha512-[a-zA-Z0-9+/]{86}==$/u;

export interface EveSandboxBuildPolicy {
  readonly target: EveCliTarget;
  readonly dockerProviderVersion?: string;
}

type Egress = "none" | "registries" | "public";
export type DockerSandboxSelection = { readonly egress: Egress; readonly providerVersion: string };
export type DockerSandboxBuild = {
  readonly provider: "eden-docker";
  readonly protocol: 1;
  readonly egress: Egress;
  readonly templateKeys: readonly string[];
  readonly canary?: DockerSandboxCanaryBuild;
};

type Reader = (path: string, maxBytes: number) => Promise<Buffer>;
type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : {};

export class DockerSandboxPolicyError extends Error {}

function refuse(reason: string): never {
  throw new DockerSandboxPolicyError(reason);
}

const version = (value: unknown): value is string => typeof value === "string" && EXACT_RELEASE.test(value);

export function dockerSandboxEgress(source: string): Egress | undefined {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
  const eveImport = /\bimport\s*\{\s*defineSandbox\s*,?\s*\}\s*from\s*(?:'eve\/sandbox'|"eve\/sandbox")\s*;?/u;
  const providerImport = /\bimport\s*\{\s*EdenDockerSandbox\s*,?\s*\}\s*from\s*(?:'@moinulmoin\/eden-sandbox-docker'|"@moinulmoin\/eden-sandbox-docker")\s*;?/u;
  if (!eveImport.test(code) || !providerImport.test(code)) return undefined;
  const match = /^\s*export\s+const\s+environment\s*=\s*EdenDockerSandbox\s*\.\s*environment\s*\(\s*(?:\{\s*(?:(?:egress|'egress'|"egress")\s*:\s*(?:'(none|registries|public)'|"(none|registries|public)")\s*,?\s*)?\})?\s*\)\s*;?\s*export\s+default\s+defineSandbox\s*\(\s*\(\s*\)\s*=>\s*environment\s*\.\s*open\s*\(\s*\)\s*,?\s*\)\s*;?\s*$/u
    .exec(code.replace(eveImport, "").replace(providerImport, ""));
  return match === null ? undefined : (match[1] ?? match[2] ?? "none") as Egress;
}

export function selectDockerSandbox(
  source: string,
  manifest: RecordValue,
  providerVersion: string,
): DockerSandboxSelection {
  const egress = dockerSandboxEgress(source);
  if (egress === undefined) {
    refuse("The Docker Linux sandbox module must select the literal EdenDockerSandbox environment with only an optional egress policy.");
  }
  if (!version(providerVersion) || object(manifest.dependencies)[DOCKER_SANDBOX_PACKAGE] !== providerVersion) {
    refuse("The Docker Linux sandbox provider is not a matching exact production dependency.");
  }
  return { egress, providerVersion };
}

export function isDockerfile(path: string): boolean {
  return /(?:^|\/)Dockerfile(?:[.]|$)|[.]Dockerfile$/iu.test(path);
}

export function assertDockerProviderLock(path: string, content: Buffer, providerVersion: string): void {
  const text = content.toString("utf8");
  if (path === "package-lock.json") {
    const packages = object(object(JSON.parse(text)).packages);
    const locked = object(packages[`node_modules/${DOCKER_SANDBOX_PACKAGE}`]);
    if (object(object(packages[""]).dependencies)[DOCKER_SANDBOX_PACKAGE] === providerVersion &&
      locked.version === providerVersion && locked.link === undefined &&
      locked.resolved === `https://registry.npmjs.org/${DOCKER_SANDBOX_PACKAGE}/-/eden-sandbox-docker-${providerVersion}.tgz` &&
      typeof locked.integrity === "string" && INTEGRITY.test(locked.integrity)) return;
  } else {
    const importer = /^importers:\r?\n(?:\r?\n)* {2}['"]?\.['"]?:\r?\n((?: {4}[^\n]*\n|\r?\n)*)/mu.exec(text)?.[1];
    const deps = /^ {4}dependencies:\r?\n((?: {6}[^\n]*\n)*)/mu.exec(importer ?? "")?.[1];
    const direct = /^ {6}['"]?@moinulmoin\/eden-sandbox-docker['"]?:\r?\n {8}specifier: ['"]?([^'"\s]+)['"]?\r?\n {8}version: ['"]?([^'("\s]+)(?:\([^\r\n'"]*\))?['"]?\r?$/mu.exec(deps ?? "");
    const packages = /^packages:\r?\n((?: {2}[^\n]*\n|\r?\n)*)/mu.exec(text)?.[1];
    const locked = [...(packages ?? "").matchAll(
      /^ {2}['"]?@moinulmoin\/eden-sandbox-docker@([^'":\s]+)['"]?:\r?\n {4}resolution: \{integrity: sha512-[a-zA-Z0-9+/]{86}==\}\r?$/gmu,
    )].some((match) => match[1] === providerVersion);
    if (direct?.[1] === providerVersion && direct[2] === providerVersion && locked) return;
  }
  refuse("The frozen lockfile does not resolve the exact Docker Linux sandbox provider from the public registry.");
}

export function dockerTemplateRoot(key: string): string {
  return `${CACHE}/${PROVIDER}/templates/${key}`;
}

export async function assertDockerTemplateLayout(root: string, keys: readonly string[]): Promise<void> {
  const directory = async (path: string, expected: readonly string[]) => {
    const absolute = join(root, path);
    if (!(await lstat(absolute).catch(() => undefined))?.isDirectory()) {
      refuse("The Docker Linux sandbox template tree is missing or is not a regular directory.");
    }
    const entries = await readdir(absolute);
    if (entries.length !== expected.length || expected.some((entry) => !entries.includes(entry))) {
      refuse("The Docker Linux sandbox template tree has missing or unexpected entries.");
    }
  };
  if (keys.length === 0 || new Set(keys).size !== keys.length || keys.some((key) => !TEMPLATE_KEY.test(key))) {
    refuse("The Docker Linux sandbox template inventory is empty or invalid.");
  }
  if (!(await lstat(join(root, ".eve")).catch(() => undefined))?.isDirectory()) {
    refuse("The Docker Linux sandbox cache parent is not a regular directory.");
  }
  await directory(CACHE, [PROVIDER]);
  await directory(`${CACHE}/${PROVIDER}`, ["templates"]);
  await directory(`${CACHE}/${PROVIDER}/templates`, keys);
  for (const key of keys) {
    const path = dockerTemplateRoot(key);
    await directory(path, ["descriptor.json"]);
    const details = await lstat(join(root, path, "descriptor.json")).catch(() => undefined);
    if (!details?.isFile() || details.nlink !== 1) refuse("The Docker Linux sandbox descriptor is not a regular unlinked file.");
  }
}

function validateSeeds(value: unknown, isExcluded: (path: string) => boolean): void {
  if (!Array.isArray(value) || value.length > MAX_FILES) refuse("The Docker Linux sandbox descriptor has an invalid seed inventory.");
  const destinations = new Set<string>();
  let totalSize = 0;
  for (const entry of value) {
    const { root, path, size, sha256, data, ...extra } = object(entry);
    if ((root !== "workspace" && root !== "skills") || typeof path !== "string" ||
      path.split("/").some((part) => part === "" || part === "." || part === ".." || Buffer.byteLength(part) > 255) ||
      [...path].some((char) => char.charCodeAt(0) < 32 || char === "\u007f" || char === "\\") ||
      Buffer.from(path).toString("utf8") !== path ||
      (root === "workspace" && (path === ".home" || path.startsWith(".home/"))) || isExcluded(path) ||
      typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
      typeof sha256 !== "string" || !TEMPLATE_KEY.test(sha256) ||
      typeof data !== "string" || data.length !== 4 * Math.ceil(size / 3) || Object.keys(extra).length !== 0) {
      refuse("The Docker Linux sandbox descriptor contains an invalid or excluded seed.");
    }
    const destination = root === "workspace" ? `/workspace/${path}` : `/workspace/.home/.agents/skills/${path}`;
    totalSize += size;
    if (totalSize > MAX_SEED_BYTES || Buffer.byteLength(destination) > 1024 || destinations.has(destination)) {
      refuse("The Docker Linux sandbox seeds exceed their bounds or repeat a destination.");
    }
    destinations.add(destination);
    const decoded = Buffer.from(data, "base64");
    if (decoded.byteLength !== size || decoded.toString("base64") !== data ||
      createHash("sha256").update(decoded).digest("hex") !== sha256) {
      refuse("The Docker Linux sandbox seed bytes do not match the descriptor size and hash.");
    }
  }
  for (const path of destinations) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (destinations.has(path.slice(0, slash))) refuse("The Docker Linux sandbox seeds use a file as a directory.");
    }
  }
}

export async function verifyDockerSandboxBuild(
  root: string,
  selection: DockerSandboxSelection,
  read: Reader,
  isExcluded: (path: string) => boolean,
): Promise<DockerSandboxBuild> {
  const json = async (path: string, limit = MAX_MANIFEST_BYTES): Promise<RecordValue> =>
    object(JSON.parse((await read(path, limit)).toString("utf8")));
  try {
    for (const [name, expected] of [
      ["eve", DOCKER_SANDBOX_EVE_VERSION], [WORLD_PACKAGE, WORLD_VERSION], [DOCKER_SANDBOX_PACKAGE, selection.providerVersion],
    ] as const) {
      const dependency = await realpath(join(root, "node_modules", name));
      const installed = relative(root, dependency);
      const manifest = installed.startsWith("node_modules/") ? await json(`${installed}/package.json`) : {};
      if (manifest.version !== expected || manifest.name !== name) {
        refuse("The installed Docker Linux sandbox provider, Eve or Postgres World does not match the supported version.");
      }
    }
    const manifest = await json(`${COMPILE}/compiled-agent-manifest.json`, MAX_CACHE_BYTES);
    if (manifest.version !== 57 || typeof manifest.appRoot !== "string" ||
      !posix.isAbsolute(manifest.appRoot) || !Array.isArray(manifest.subagents) ||
      object(object(object(manifest.config).experimental).workflow).world !== WORLD_PACKAGE) {
      refuse("The compiled Eve agent does not prove the supported manifest and Postgres World selection.");
    }
    const nodes = new Map<string, { parent?: string; agent: RecordValue }>([["__root__", { agent: manifest }]]);
    for (const raw of manifest.subagents) {
      const { nodeId, parentNodeId, agent } = object(raw);
      if (typeof nodeId !== "string" || !nodeId.length || nodes.has(nodeId) || typeof parentNodeId !== "string") {
        refuse("The compiled Eve agent graph has an invalid or duplicate node.");
      }
      nodes.set(nodeId, { parent: parentNodeId, agent: object(agent) });
    }
    const owners = new Set<string>();
    const rooted = new Set(["__root__"]);
    for (const [id, { parent, agent }] of nodes) {
      const seen = new Set([id]);
      for (let ancestor = parent; ancestor !== undefined && !rooted.has(ancestor); ancestor = nodes.get(ancestor)?.parent) {
        if (!nodes.has(ancestor) || seen.has(ancestor)) refuse("The compiled Eve agent graph has a missing or circular parent.");
        seen.add(ancestor);
      }
      for (const ancestor of seen) rooted.add(ancestor);
      const sandbox = object(agent.sandbox);
      if (sandbox.inheritsParent === true && parent !== undefined) continue;
      if (sandbox.inheritsParent !== undefined || sandbox.providerName !== PROVIDER ||
        sandbox.environmentExportName !== "environment" || typeof sandbox.sourceId !== "string") {
        refuse("A compiled Eve agent selected an unsupported or mixed sandbox provider.");
      }
      const binding = object(object(object(agent.bindings)[sandbox.sourceId]).backing);
      const path = binding.kind === "filesystem" && typeof binding.sourcePath === "string" && posix.isAbsolute(binding.sourcePath)
        ? posix.relative(manifest.appRoot, binding.sourcePath) : "";
      if (!path.startsWith("agent/")) refuse("A compiled Eve sandbox did not select an application sandbox module.");
      const source = await read(path, MAX_MANIFEST_BYTES);
      if (dockerSandboxEgress(source.toString("utf8")) !== selection.egress ||
        sandbox.revisionHash !== createHash("sha256").update("sandbox-source\0").update(source).digest("hex")) {
        refuse("A compiled Eve sandbox did not match its captured literal module and target egress.");
      }
      owners.add(id);
    }
    const prepared = await json(`${COMPILE}/sandbox-prepared-artifacts.json`, MAX_CACHE_BYTES);
    if (Object.keys(prepared).length !== 3 || prepared.kind !== "eve-sandbox-prepared-artifacts" || prepared.version !== 2 ||
      !Array.isArray(prepared.entries) || prepared.entries.length !== owners.size) {
      refuse("The Eve build did not prepare exactly one Docker Linux sandbox artifact per independent local agent.");
    }
    const descriptors = new Map<string, RecordValue>();
    for (const entry of prepared.entries) {
      const { nodeId, providerName, artifact, ...entryExtras } = object(entry);
      const { provider, version, templateKey, egress, seeds, ...extra } = object(artifact);
      if (typeof nodeId !== "string" || !owners.delete(nodeId) || providerName !== PROVIDER ||
        provider !== PROVIDER || version !== 1 || typeof templateKey !== "string" || !TEMPLATE_KEY.test(templateKey) ||
        egress !== selection.egress || Object.keys(entryExtras).length !== 0 || Object.keys(extra).length !== 0) {
        refuse("The Eve prepared artifacts disagree with the compiled Docker Linux sandbox selection.");
      }
      validateSeeds(seeds, isExcluded);
      const normalized = { provider, version, templateKey, egress, seeds };
      const previous = descriptors.get(templateKey);
      if (previous !== undefined && !isDeepStrictEqual(previous, normalized)) refuse("Two Eve sandbox artifacts disagree on a template key.");
      descriptors.set(templateKey, normalized);
    }
    const templateKeys = [...descriptors.keys()].sort((left, right) => left.localeCompare(right));
    await assertDockerTemplateLayout(root, templateKeys);
    let totalBytes = 0;
    for (const key of templateKeys) {
      const bytes = await read(`${dockerTemplateRoot(key)}/descriptor.json`, MAX_CACHE_BYTES - totalBytes);
      totalBytes += bytes.byteLength;
      if (!isDeepStrictEqual(JSON.parse(bytes.toString("utf8")), descriptors.get(key))) {
        refuse("The cached Docker Linux sandbox descriptor does not match the compiled Eve artifact.");
      }
    }
    const canary = await lstat(join(root, DOCKER_SANDBOX_CANARY_METADATA)).then(
      () => readDockerSandboxCanaryBuild(root, selection, read),
      (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return undefined; },
    );
    return { provider: PROVIDER, protocol: 1, egress: selection.egress, templateKeys, ...(canary === undefined ? {} : { canary }) };
  } catch (error: unknown) {
    if (error instanceof DockerSandboxPolicyError) throw error;
    refuse("The Docker Linux sandbox build evidence could not be read as regular files inside the immutable snapshot.");
  }
}

import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DockerSandboxSelection } from "./eve-docker-sandbox-build.js";

export const DOCKER_SANDBOX_CANARY_HELPER = ".output/.eve/compile/eden-docker-sandbox-canary.mjs";
export const DOCKER_SANDBOX_CANARY_BINDING = ".output/.eve/compile/eden-docker-sandbox-root.mjs";
export const DOCKER_SANDBOX_CANARY_METADATA = ".output/.eve/compile/eden-docker-sandbox-canary.json";
export const DOCKER_SANDBOX_CANARY_INPUT_BYTES = 16 * 1024;
export const DOCKER_SANDBOX_CANARY_OUTPUT_BYTES = 4096;
export const DOCKER_SANDBOX_CANARY_TIMEOUT_MS = 600_000;
export const DOCKER_SANDBOX_PROBE_REMEDIATION = "Restore the matching broker and immutable Eve image, resolve the recorded canary evidence, then rerun the internal Docker deploy.";
export const DOCKER_SANDBOX_ISOLATION_REMEDIATION = "Correct the Docker topology and rerun the isolation proof. Use none on a fresh target if the HTTPS edge cannot be proved.";

const MANIFEST = ".output/.eve/compile/compiled-agent-manifest.json";
const PREPARED = ".output/.eve/compile/sandbox-prepared-artifacts.json";
const HASH = /^[0-9a-f]{64}$/u;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Reader = (path: string, maxBytes: number) => Promise<Buffer>;

export interface DockerSandboxCanaryMetadata {
  readonly version: 1;
  readonly nodeId: "__root__";
  readonly provider: "eden-docker";
  readonly protocol: 1;
  readonly providerVersion: string;
  readonly egress: "none" | "registries" | "public";
  readonly sourceId: string;
  readonly sourcePath: string;
  readonly exportName: string;
  readonly environmentExportName: string;
  readonly revisionHash: string;
  readonly manifestSha256: string;
  readonly preparedSha256: string;
  readonly artifactSha256: string;
  readonly descriptorSha256: string;
  readonly templateKey: string;
  readonly bindingSha256: string;
  readonly helperSha256: string;
}

export interface DockerSandboxCanaryBuild {
  readonly metadata: DockerSandboxCanaryMetadata;
  readonly metadataSha256: string;
}

export type DockerSandboxCanaryWitness = {
  readonly kind: "eve" | "broker" | "database";
  readonly address: string;
  readonly port: number;
} | {
  readonly kind: "gateway";
  readonly address: string;
  readonly port: number;
  readonly nonce: string;
};

export type DockerSandboxCanaryInput = {
  readonly version: 1;
  readonly stage: "dry-load";
  readonly build: DockerSandboxCanaryBuild;
} | {
  readonly version: 1;
  readonly stage: "probe";
  readonly build: DockerSandboxCanaryBuild;
  readonly sessions: readonly [string, string];
  readonly nonce: string;
  readonly witnesses: readonly DockerSandboxCanaryWitness[];
};

export type DockerSandboxCanaryStage = "input" | "materialize" | "load" | "open" | "files" | "ownership" | "raw-network" | "egress" | "cleanup" | "complete";
export type DockerSandboxCanaryCode = "EVE_DOCKER_SANDBOX_CANARY_READY" | "EVE_DOCKER_SANDBOX_PROBE" | "EVE_DOCKER_SANDBOX_ISOLATION" | "CLEANUP_UNVERIFIED";
export interface DockerSandboxCanaryVerdict {
  readonly version: 1;
  readonly ok: boolean;
  readonly stage: DockerSandboxCanaryStage;
  readonly code: DockerSandboxCanaryCode;
  readonly cleanup: "not-opened" | "ended" | "unverified";
}

export class DockerSandboxCanaryError extends Error {
  readonly code = "EVE_DOCKER_SANDBOX_PROBE";
  readonly remediation = DOCKER_SANDBOX_PROBE_REMEDIATION;

  constructor() {
    super("The bounded compiled-root canary could not be verified.");
  }
}

export type DockerSandboxCanaryExecutor = (
  containerId: string,
  request: ReturnType<typeof dockerSandboxCanaryExec>,
) => Promise<{ readonly stdout: string; readonly exitCode: number }>;

export async function runDockerSandboxCanary(
  exec: DockerSandboxCanaryExecutor,
  containerId: string,
  input: DockerSandboxCanaryInput,
): Promise<DockerSandboxCanaryVerdict> {
  try {
    if (!/^[0-9a-f]{64}$/u.test(containerId)) throw new DockerSandboxCanaryError();
    const result = await exec(containerId, dockerSandboxCanaryExec(input));
    const verdict = parseDockerSandboxCanaryVerdict(result.stdout, result.exitCode);
    if (verdict.ok && (verdict.stage !== "complete" || verdict.cleanup !== (input.stage === "probe" ? "ended" : "not-opened"))) throw new DockerSandboxCanaryError();
    return verdict;
  } catch {
    throw new DockerSandboxCanaryError();
  }
}

async function boundedFile(root: string, path: string, maxBytes: number): Promise<Buffer> {
  const file = join(root, path);
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes || await realpath(file) !== file) throw new Error();
  const bytes = await readFile(file);
  const after = await lstat(file);
  if (bytes.length > maxBytes || before.ino !== after.ino || before.dev !== after.dev ||
    before.size !== after.size || before.mtimeMs !== after.mtimeMs || after.nlink !== 1) throw new Error();
  return bytes;
}

export async function readDockerSandboxCanaryBuild(
  root: string,
  selection: DockerSandboxSelection,
  read: Reader = (path, max) => boundedFile(root, path, max),
): Promise<DockerSandboxCanaryBuild> {
  try {
    const metadataBytes = await read(DOCKER_SANDBOX_CANARY_METADATA, 16 * 1024);
    const metadata = JSON.parse(metadataBytes.toString("utf8")) as DockerSandboxCanaryMetadata;
    const manifestBytes = await read(MANIFEST, 64 * 1024 * 1024);
    const preparedBytes = await read(PREPARED, 64 * 1024 * 1024);
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const prepared = JSON.parse(preparedBytes.toString("utf8"));
    const sandbox = manifest.sandbox;
    const exportName: unknown = sandbox?.exportName ?? "default";
    const sourcePath = typeof manifest.appRoot === "string" && typeof manifest.bindings?.[sandbox?.sourceId]?.backing?.sourcePath === "string"
      ? posix.relative(manifest.appRoot, manifest.bindings[sandbox.sourceId].backing.sourcePath) : "";
    if (!sourcePath.startsWith("agent/") || sourcePath.split("/").some((part) => part === ".." || part === "")) throw new Error();
    const source = await read(sourcePath, 1024 * 1024);
    const entries = prepared.entries?.filter((entry: { nodeId?: unknown }) => entry.nodeId === "__root__");
    if (manifest.version !== 57 || sandbox?.inheritsParent !== undefined || sandbox?.providerName !== "eden-docker" ||
      manifest.bindings[sandbox.sourceId].backing.kind !== "filesystem" ||
      prepared.kind !== "eve-sandbox-prepared-artifacts" || prepared.version !== 2 || entries?.length !== 1 ||
      entries[0].providerName !== "eden-docker") throw new Error();
    const artifact = entries[0].artifact;
    if (!HASH.test(artifact?.templateKey) || artifact.provider !== "eden-docker" || artifact.version !== 1 ||
      artifact.egress !== selection.egress || typeof exportName !== "string" || exportName.length === 0 ||
      sandbox.environmentExportName !== "environment") throw new Error();
    const descriptorBytes = await read(`.eve/sandbox-cache/eden-docker/templates/${artifact.templateKey}/descriptor.json`, 64 * 1024 * 1024);
    if (!isDeepStrictEqual(JSON.parse(descriptorBytes.toString("utf8")), artifact)) throw new Error();
    const expected: DockerSandboxCanaryMetadata = {
      version: 1, nodeId: "__root__", provider: "eden-docker", protocol: 1,
      providerVersion: selection.providerVersion, egress: selection.egress,
      sourceId: sandbox.sourceId, sourcePath, exportName,
      environmentExportName: sandbox.environmentExportName,
      revisionHash: createHash("sha256").update("sandbox-source\0").update(source).digest("hex"),
      manifestSha256: digest(manifestBytes), preparedSha256: digest(preparedBytes),
      artifactSha256: digest(Buffer.from(JSON.stringify(artifact))), descriptorSha256: digest(descriptorBytes),
      templateKey: artifact.templateKey,
      bindingSha256: digest(await read(DOCKER_SANDBOX_CANARY_BINDING, 8 * 1024 * 1024)),
      helperSha256: digest(await read(DOCKER_SANDBOX_CANARY_HELPER, 128 * 1024)),
    };
    if (sandbox.revisionHash !== expected.revisionHash || !isDeepStrictEqual(metadata, expected)) throw new Error();
    return { metadata: expected, metadataSha256: digest(metadataBytes) };
  } catch {
    throw new DockerSandboxCanaryError();
  }
}

export async function dockerSandboxCanaryBuildStep(selection: DockerSandboxSelection): Promise<string> {
  if (!["none", "registries", "public"].includes(selection.egress) ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(selection.providerVersion)) throw new DockerSandboxCanaryError();
  const local = new URL("./sandbox-docker/canary.mjs", import.meta.url);
  const source = await readFile(local, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return readFile(new URL("../sandbox-docker/canary.mjs", import.meta.url), "utf8");
  });
  if (source.includes("\nEDEN_DOCKER_CANARY_SOURCE\n")) throw new Error();
  const input = JSON.stringify({ version: 1, stage: "materialize", selection });
  return `\nRUN <<'EDEN_DOCKER_CANARY_BUILD'\nset -eu\ncat > ${DOCKER_SANDBOX_CANARY_HELPER} <<'EDEN_DOCKER_CANARY_SOURCE'\n${source}\nEDEN_DOCKER_CANARY_SOURCE\nprintf '%s\\n' '${input}' | node ${DOCKER_SANDBOX_CANARY_HELPER}\nEDEN_DOCKER_CANARY_BUILD\n`;
}

export function dockerSandboxCanaryExec(input: DockerSandboxCanaryInput): {
  readonly command: readonly string[];
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
} {
  const stdin = `${JSON.stringify(input)}\n`;
  if (Buffer.byteLength(stdin) > DOCKER_SANDBOX_CANARY_INPUT_BYTES) throw new DockerSandboxCanaryError();
  return {
    command: ["node", `/workspace/${DOCKER_SANDBOX_CANARY_HELPER}`], stdin,
    timeoutMs: input.stage === "dry-load" ? 30_000 : DOCKER_SANDBOX_CANARY_TIMEOUT_MS,
    maxOutputBytes: DOCKER_SANDBOX_CANARY_OUTPUT_BYTES,
  };
}

export function parseDockerSandboxCanaryVerdict(stdout: string, exitCode: number): DockerSandboxCanaryVerdict {
  try {
    if (Buffer.byteLength(stdout) > DOCKER_SANDBOX_CANARY_OUTPUT_BYTES || !Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255) throw new DockerSandboxCanaryError();
    const value = JSON.parse(stdout) as DockerSandboxCanaryVerdict;
    if (value === null || typeof value !== "object" || Object.keys(value).sort().join(",") !== "cleanup,code,ok,stage,version" ||
      value.version !== 1 || typeof value.ok !== "boolean" || value.ok !== (exitCode === 0) ||
      !["input", "materialize", "load", "open", "files", "ownership", "raw-network", "egress", "cleanup", "complete"].includes(value.stage) ||
      !["not-opened", "ended", "unverified"].includes(value.cleanup) ||
      !["EVE_DOCKER_SANDBOX_CANARY_READY", "EVE_DOCKER_SANDBOX_PROBE", "EVE_DOCKER_SANDBOX_ISOLATION", "CLEANUP_UNVERIFIED"].includes(value.code) ||
      value.ok !== (value.code === "EVE_DOCKER_SANDBOX_CANARY_READY") ||
      (value.ok && value.stage !== "complete" && value.stage !== "materialize") ||
      (value.code === "CLEANUP_UNVERIFIED") !== (value.cleanup === "unverified")) throw new DockerSandboxCanaryError();
    return value;
  } catch {
    throw new DockerSandboxCanaryError();
  }
}

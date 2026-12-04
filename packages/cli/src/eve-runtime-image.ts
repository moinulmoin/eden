import {
  execFile,
} from "node:child_process";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readlink,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  join,
  relative,
  resolve,
} from "node:path";
import {
  isDeepStrictEqual,
  promisify,
} from "node:util";

import {
  eveDockerBuildArgs,
  eveDockerHostArgs,
  EvePackagingError,
  EVE_SANDBOX_CACHE_ROOT,
  eveSnapshotSourceEntries,
  imageReference as packagingImageReference,
  IMAGE_ID_PATTERN,
  isWithin,
  jsonBytes,
  pinnedEveDockerEnvironment,
  removeScopedEveDockerImage,
  safeError as errorRecord,
  safeRelativePath,
  sha256,
  type EveNodeImage,
  type EvePackagingCheck,
  type EvePackagingCode,
  type EveProjectBuildCandidate,
  type EveProjectOutput,
} from "./eve-packaging.js";
import {
  assertDockerTemplateLayout, DOCKER_SANDBOX_POLICY_CODE, DOCKER_SANDBOX_REMEDIATION,
} from "./eve-docker-sandbox-build.js";
import type { EveCliTarget } from "./eve.js";
import {
  DOCKER_SANDBOX_PROBE_REMEDIATION, readDockerSandboxCanaryBuild, runDockerSandboxCanary,
  type DockerSandboxCanaryExecutor,
} from "./eve-docker-sandbox-canary.js";
import {
  bootstrapEveDockerPostgresProbe,
  createEveDockerProbeContainer,
  EveDockerPostgresError,
  type EveDockerProbeEvidence,
} from "./eve-docker-postgres.js";
import {
  EVE_HOST_ENVIRONMENT as HOST_ENVIRONMENT,
  EVE_START_COMMAND as START_COMMAND,
  type EveRuntimeInjection,
} from "./eve-runtime-config.js";

const execFileAsync = promisify(execFile);

const HEALTH_PATH = "/eve/v1/health" as const;
const INTERNAL_PORT = 8080 as const;
const FORBIDDEN_RUNTIME_NAMES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".npmrc",
  ".pnpmrc",
  ".pypirc",
  ".yarnrc",
  ".yarnrc.yml",
  "credentials.json",
  "service-account.json",
]);

export interface EveHostRequirements {
  readonly architecture: string;
  readonly world: "supported" | "unsupported" | "unknown";
  readonly sandbox: "supported" | "unsupported" | "unknown";
  readonly privileged: boolean;
  readonly devices: "none" | "required" | "unknown";
  readonly kernel: "supported" | "unsupported" | "unknown";
  readonly network: "supported" | "unsupported" | "unknown";
  readonly durableLocalFilesystem: boolean;
}

export interface EveRuntimeClosureFile {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly symbolicLink: boolean;
}

export interface EveRuntimeNativeModule {
  readonly path: string;
  readonly sha256: string;
  readonly platform: "linux/amd64";
}

export interface EveRuntimeClosure {
  readonly root: "/workspace/node_modules";
  readonly outputDigest: string;
  readonly dependencyDigest: string;
  readonly digest: string;
  readonly files: readonly EveRuntimeClosureFile[];
  readonly nativeModules: readonly EveRuntimeNativeModule[];
  readonly eveStartClosureRetained: true;
  readonly builderOnlyMaterialExcluded: true;
  /**
   * The prepared sandbox-template tree shipped at
   * `/workspace/.eve/sandbox-cache`. Present only when this Eve build
   * prepared a sandbox template; without it Eve's sandbox tools fail on the
   * deployed agent.
   */
  readonly sandboxTemplate?: {
    readonly root: "/workspace/.eve/sandbox-cache";
    readonly digest: string;
    readonly files: readonly EveRuntimeClosureFile[];
  };
}

export interface EveRuntimeImage extends EveRuntimeImageMetadata {
  readonly runtimeClosure: EveRuntimeClosure;
}

export interface EveRuntimeImageMetadata {
  readonly dockerfilePath: string;
  readonly runtimeContextPath: string;
  readonly platform: "linux/amd64";
  readonly builderImage: string;
  readonly runtimeImage: string;
  readonly imageId: string;
  readonly imageReference: string;
  readonly imageDigest: string;
  readonly launchCommand: typeof START_COMMAND;
  readonly workingDirectory: "/workspace";
  readonly hostEnvironment: typeof HOST_ENVIRONMENT;
  readonly publicOrigin?: string;
  readonly generatedOutput: EveProjectOutput;
}

export interface EveRuntimeStatus {
  readonly listenHost: "0.0.0.0";
  readonly listenPort: 8080;
  readonly healthMethod: "GET";
  readonly healthPath: typeof HEALTH_PATH;
  readonly healthStatus: "ready";
  readonly healthVerified: true;
  readonly healthVerifiedAt: string;
  readonly durableLocalFilesystemClaim: false;
}

export interface EveRuntimeCleanup {
  readonly bootContainerId: string | null;
  readonly bootContainerRemoved: boolean;
  readonly imageIdentity: "exact" | "indeterminate";
  readonly imageRetained: boolean;
  readonly verified: boolean;
}

export interface EveRuntimeImageRequest {
  readonly candidate: EveProjectBuildCandidate;
  readonly nodeImage: EveNodeImage;
  readonly target?: EveCliTarget;
  readonly dockerCommand?: string;
  readonly dockerHost?: string;
  readonly assertPinned?: () => Promise<void>;
  readonly bootNetwork?: string;
  readonly bootPostgresUrl?: string;
  readonly bootProbeEvidence?: EveDockerProbeEvidence;
  readonly healthTimeoutMs?: number;
  readonly healthPollIntervalMs?: number;
  readonly fetchHealth?: (
    url: string,
    init?: RequestInit,
  ) => Promise<Response>;
  readonly hostRequirements?: EveHostRequirements;
  readonly publicOrigin?: string;
  readonly runtimeInjection?: EveRuntimeInjection;
  /**
   * The Workflow World specifier resolved by `eve build`
   * (`config.experimental.workflow.world`). When it selects a known durable
   * World with a one-time schema setup, Eden runs that setup inside the boot
   * probe — idempotently, before health — so the deployed container finds the
   * schema already present.
   */
  readonly workflowWorld?: string;
  readonly sandboxCanaryExec?: DockerSandboxCanaryExecutor;
  /**
   * Preflight must remove its disposable runtime image after health proof.
   * Deploy may retain the exact image for the publication handoff.
   */
  readonly retainImage?: boolean;
}

export interface EveRuntimeImageDiscardRequest {
  readonly imageId: string;
  readonly generationId: string;
  readonly generationRoot: string;
  readonly dockerCommand?: string;
  readonly dockerHost?: string;
  readonly assertPinned?: () => Promise<void>;
}

export interface EveRuntimeImageResult {
  readonly schemaVersion: 1;
  readonly worker: "eve-packaging-worker";
  readonly operation: "runtime-image";
  readonly status: "ready" | "blocked";
  readonly returnCode: EvePackagingCode | "EVE_PACKAGE_READY";
  readonly deployable: boolean;
  readonly candidate: EveProjectBuildCandidate;
  readonly image: EveRuntimeImage | null;
  readonly runtime: EveRuntimeStatus | null;
  readonly cleanup: EveRuntimeCleanup;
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

interface RuntimeClosureCapture {
  readonly files: readonly EveRuntimeClosureFile[];
  readonly nativeModules: readonly EveRuntimeNativeModule[];
  readonly outputDigest: string;
  readonly dependencyDigest: string;
  readonly digest: string;
  readonly sandbox?: {
    readonly digest: string;
    readonly files: readonly EveRuntimeClosureFile[];
  };
}

interface DockerState {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  readonly hostArgs: readonly string[];
  readonly assertPinned?: () => Promise<void>;
  readonly generationRoot: string;
  readonly imageIdPath: string;
  readonly imageLabel: string;
  imageBuilt: boolean;
  imageId: string | undefined;
  containerId: string | undefined;
  probeContainer?: Awaited<ReturnType<typeof createEveDockerProbeContainer>>;
  imageRetained: boolean;
}

async function assertFreshOwnedFilePath(
  path: string,
  root: string,
  subject: string,
): Promise<string> {
  const canonicalRoot = await realpath(root).catch(() => undefined);
  const canonicalParent = await realpath(dirname(path)).catch(() => undefined);
  const existing = await lstat(path).catch(() => undefined);
  if (
    canonicalRoot === undefined ||
    canonicalParent === undefined ||
    !isWithin(canonicalRoot, resolve(canonicalParent)) ||
    existing !== undefined
  ) {
    throw packagingError(
      "ROOT_INVALID",
      subject,
      "An Eden-owned generated path was missing a regular parent or was already occupied.",
      "Create a fresh Eden-owned generation and retry without following symbolic links.",
    );
  }
  return canonicalParent;
}

async function verifyOwnedFilePath(
  path: string,
  root: string,
  expectedParent: string,
  subject: string,
): Promise<void> {
  const canonicalRoot = await realpath(root).catch(() => undefined);
  const canonicalParent = await realpath(dirname(path)).catch(() => undefined);
  const details = await lstat(path).catch(() => undefined);
  const canonicalPath = await realpath(path).catch(() => undefined);
  if (
    canonicalRoot === undefined ||
    canonicalParent !== expectedParent ||
    details === undefined ||
    !details.isFile() ||
    details.isSymbolicLink() ||
    canonicalPath === undefined ||
    !isWithin(canonicalRoot, resolve(canonicalPath))
  ) {
    throw packagingError(
      "SOURCE_RACE",
      subject,
      "An Eden-owned generated path changed or escaped during creation.",
      "Discard the mixed-generation candidate and retry from a clean Eden-owned generation.",
    );
  }
}

function imageReference(nodeImage: EveNodeImage): string {
  return packagingImageReference(
    nodeImage,
    "The runtime image requires an immutable Linux/amd64 Node 24 image.",
    "Supply the verified Node 24 image reference and sha256 digest.",
  );
}

function packagingError(
  code: EvePackagingCode,
  subject: string,
  reason: string,
  remediation: string,
): EvePackagingError {
  return new EvePackagingError({
    code,
    subject,
    reason,
    remediation,
  });
}

export function validateEveHostRequirements(
  requirements: EveHostRequirements,
): void {
  if (requirements.architecture !== "linux/amd64") {
    throw packagingError(
      "DOCKER_PLATFORM_BLOCKED",
      "architecture",
      "The Eve Container requires Linux/amd64 execution.",
      "Run the project with a Docker/OrbStack builder that can prove linux/amd64; no alternate architecture is selected.",
    );
  }
  if (requirements.world !== "supported") {
    throw packagingError(
      "UNSUPPORTED_HOST_REQUIREMENT",
      "Workflow World",
      "The selected Workflow World has an unknown or unsupported Container host requirement.",
      "Configure a project-owned Eve-compatible World whose runtime requirements are supported by a disposable Linux/amd64 Container.",
    );
  }
  if (requirements.sandbox !== "supported") {
    throw packagingError(
      "UNSUPPORTED_HOST_REQUIREMENT",
      "sandbox",
      "The selected Eve sandbox has an unknown or unsupported Container host requirement.",
      "Use a sandbox that can prewarm without privileged, device, or host-kernel access, or run the project outside Eden Deploy.",
    );
  }
  if (requirements.privileged) {
    throw packagingError(
      "UNSUPPORTED_HOST_REQUIREMENT",
      "privileged execution",
      "The Eve project requires privileged Container execution outside the hosting contract.",
      "Remove the privileged requirement or run the project on a host that explicitly supports it; Eden does not adapt or substitute the runtime.",
    );
  }
  if (requirements.devices !== "none") {
    throw packagingError(
      "UNSUPPORTED_HOST_REQUIREMENT",
      "device access",
      "The Eve project requires a device or unknown device capability outside the hosting contract.",
      "Remove the device requirement or choose a supported host; Eden does not grant devices or fall back to Agent.",
    );
  }
  if (requirements.kernel !== "supported") {
    throw packagingError(
      "UNSUPPORTED_HOST_REQUIREMENT",
      "kernel capability",
      "The Eve project requires an unknown or unsupported host-kernel capability.",
      "Use only the documented process, network, and disposable-filesystem capabilities of the Linux/amd64 Container.",
    );
  }
  if (requirements.network !== "supported") {
    throw packagingError(
      "UNSUPPORTED_HOST_REQUIREMENT",
      "outbound network",
      "The Eve project requires an unknown or unsupported Container network capability.",
      "Use only bounded outbound networking supported by the Linux/amd64 Container; Eden does not provide a network adapter or fallback.",
    );
  }
  if (requirements.durableLocalFilesystem) {
    throw packagingError(
      "UNSUPPORTED_HOST_REQUIREMENT",
      "durable local filesystem",
      "The Eve project requires durable local Container filesystem state.",
      "Configure a project-owned durable Eve-compatible World or external service; Container-local disk is disposable.",
    );
  }
}

async function readRegularFile(
  path: string,
  containmentRoot?: string,
): Promise<{
  readonly bytes: Buffer;
  readonly sha256: string;
}> {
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
    throw packagingError(
      "RUNTIME_CLOSURE_INCOMPLETE",
      safeRelativePath(containmentRoot ?? dirname(path), path),
      "The candidate runtime file parent escaped its immutable runtime root.",
      "Regenerate the immutable Eve candidate with regular runtime files inside the snapshot.",
    );
  }
  const details = await lstat(path).catch(() => undefined);
  if (details === undefined || !details.isFile() || details.isSymbolicLink()) {
    throw packagingError(
      "RUNTIME_CLOSURE_INCOMPLETE",
      path,
      "The candidate runtime closure contains a missing or non-regular file.",
      "Regenerate the immutable Eve candidate with a complete output and project-local start closure.",
    );
  }
  const bytes = await readFile(path);
  const secondRead = await readFile(path).catch(() => undefined);
  const parentAfter = containmentRoot === undefined
    ? undefined
    : await realpath(dirname(path)).catch(() => undefined);
  if (
    secondRead === undefined ||
    !bytes.equals(secondRead) ||
    (containmentRoot !== undefined && parentAfter !== parentBefore)
  ) {
    throw packagingError(
      "SOURCE_RACE",
      safeRelativePath(containmentRoot ?? dirname(path), path),
      "The candidate runtime file parent changed during validation.",
      "Discard the mixed-generation runtime candidate and rebuild from quiescent inputs.",
    );
  }
  return { bytes, sha256: sha256(bytes) };
}

async function captureRuntimeTree(
  root: string,
  snapshotRoot: string,
  label: "output" | "dependencies" | "sandbox-template",
): Promise<{
  readonly files: readonly EveRuntimeClosureFile[];
  readonly nativeModules: readonly EveRuntimeNativeModule[];
  readonly digest: string;
}> {
  const canonicalRoot = await realpath(root).catch(() => undefined);
  const canonicalSnapshotRoot = await realpath(snapshotRoot).catch(() => undefined);
  if (
    canonicalRoot === undefined ||
    canonicalSnapshotRoot === undefined ||
    !isWithin(canonicalSnapshotRoot, resolve(canonicalRoot))
  ) {
    throw packagingError(
      "RUNTIME_CLOSURE_INCOMPLETE",
      safeRelativePath(snapshotRoot, root),
      "The candidate runtime closure root is missing or escapes the immutable snapshot.",
      "Regenerate the immutable Eve candidate with regular runtime roots inside the snapshot.",
    );
  }
  const files: EveRuntimeClosureFile[] = [];
  const nativeModules: EveRuntimeNativeModule[] = [];
  const visit = async (directory: string): Promise<void> => {
    const directoryDetails = await lstat(directory).catch(() => undefined);
    const directoryCanonical = await realpath(directory).catch(() => undefined);
    if (
      directoryDetails === undefined ||
      !directoryDetails.isDirectory() ||
      directoryDetails.isSymbolicLink() ||
      directoryCanonical === undefined ||
      !isWithin(canonicalSnapshotRoot, resolve(directoryCanonical))
    ) {
      throw packagingError(
        "RUNTIME_CLOSURE_INCOMPLETE",
        safeRelativePath(canonicalSnapshotRoot, directory),
        "The candidate runtime closure directory escaped or changed during validation.",
        "Regenerate the immutable Eve candidate with regular runtime directories inside the snapshot.",
      );
    }
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const candidate = join(directory, entry.name);
      const relativePath = safeRelativePath(canonicalSnapshotRoot, candidate);
      if (FORBIDDEN_RUNTIME_NAMES.has(entry.name) ||
        entry.name.startsWith(".env") ||
        entry.name.endsWith(".pem") ||
        entry.name.endsWith(".key")) {
        throw packagingError(
          "SECRET_EXCLUSION_FAILED",
          relativePath,
          "The candidate runtime closure contains an environment or credential file.",
          "Remove credential material from the project dependency/output closure and rebuild the candidate.",
        );
      }
      if (entry.isSymbolicLink()) {
        const resolved = await realpath(candidate).catch(() => undefined);
        if (
          resolved === undefined ||
          !isWithin(canonicalRoot, resolve(resolved))
        ) {
          throw packagingError(
            "RUNTIME_CLOSURE_INCOMPLETE",
            relativePath,
            "The candidate runtime closure contains a symbolic link that escapes its runtime root.",
            "Materialize the Eve output and dependencies inside the immutable runtime closure before image assembly.",
          );
        }
        const targetParts = safeRelativePath(canonicalRoot, resolve(resolved))
          .split("/");
        if (
          targetParts.some((part) =>
            FORBIDDEN_RUNTIME_NAMES.has(part) ||
            part.startsWith(".env") ||
            part.endsWith(".pem") ||
            part.endsWith(".key")
          )
        ) {
          throw packagingError(
            "SECRET_EXCLUSION_FAILED",
            relativePath,
            "The candidate runtime closure contains a symbolic link to credential or environment material.",
            "Remove links to credential material from the project dependency/output closure and rebuild the candidate.",
          );
        }
        await validateRuntimeTargetTree(
          resolve(resolved),
          canonicalRoot,
          new Set<string>(),
        );
        files.push({
          path: relativePath,
          sha256: `link:${await readlink(candidate)}`,
          byteLength: 0,
          symbolicLink: true,
        });
        continue;
      }
      if (entry.isDirectory()) {
        await visit(candidate);
        continue;
      }
      if (!entry.isFile()) {
        throw packagingError(
          "RUNTIME_CLOSURE_INCOMPLETE",
          relativePath,
          "The candidate runtime closure contains a device, socket, FIFO, or other unsupported file.",
          "Regenerate the Eve candidate with regular runtime files only.",
        );
      }
      const { bytes, sha256: digest } = await readRegularFile(
        candidate,
        canonicalRoot,
      );
      files.push({
        path: relativePath,
        sha256: digest,
        byteLength: bytes.byteLength,
        symbolicLink: false,
      });
      if (entry.name.endsWith(".node")) {
        const fileResult = await execFileAsync("file", [candidate], {
          env: safeDockerEnvironment(),
          maxBuffer: 1024 * 1024,
        }).catch(() => undefined);
        if (
          fileResult === undefined ||
          !/ELF 64-bit/u.test(fileResult.stdout)
        ) {
          throw packagingError(
            "RUNTIME_CLOSURE_INCOMPLETE",
            relativePath,
            "A native Eve dependency could not be verified as a loadable module.",
            "Rebuild native dependencies for Linux/amd64 inside the immutable builder.",
          );
        }
        if (!/(?:x86-64|x86_64|AMD64)/u.test(fileResult.stdout)) {
          throw packagingError(
            "RUNTIME_CLOSURE_INCOMPLETE",
            relativePath,
            "A native Eve dependency was built for an unsupported architecture.",
            "Rebuild native dependencies for Linux/amd64 inside the immutable builder.",
          );
        }
        nativeModules.push({
          path: relativePath,
          sha256: digest,
          platform: "linux/amd64",
        });
      }
    }
  };
  await visit(canonicalRoot);
  nativeModules.sort((left, right) => left.path.localeCompare(right.path));
  return {
    files,
    nativeModules,
    digest: sha256(jsonBytes({
      label,
      files,
      nativeModules,
    })),
  };
}

async function validateRuntimeTargetTree(
  path: string,
  root: string,
  visited: Set<string>,
): Promise<void> {
  const details = await lstat(path).catch(() => undefined);
  const canonical = await realpath(path).catch(() => undefined);
  if (
    details === undefined ||
    canonical === undefined ||
    !isWithin(root, resolve(canonical))
  ) {
    throw packagingError(
      "RUNTIME_CLOSURE_INCOMPLETE",
      safeRelativePath(root, path),
      "A runtime closure link target is missing or escapes its runtime root.",
      "Materialize the Eve output and dependencies inside the immutable runtime closure before image assembly.",
    );
  }
  const canonicalPath = resolve(canonical);
  if (visited.has(canonicalPath)) return;
  visited.add(canonicalPath);
  const targetName = canonicalPath.split("/").at(-1) ?? "";
  if (
    FORBIDDEN_RUNTIME_NAMES.has(targetName) ||
    targetName.startsWith(".env") ||
    targetName.endsWith(".pem") ||
    targetName.endsWith(".key")
  ) {
    throw packagingError(
      "SECRET_EXCLUSION_FAILED",
      safeRelativePath(root, path),
      "A runtime closure link target is credential or environment material.",
      "Remove credential material from the project dependency/output closure and rebuild the candidate.",
    );
  }
  if (details.isDirectory()) {
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries) {
      await validateRuntimeTargetTree(
        join(path, entry.name),
        root,
        visited,
      );
    }
    return;
  }
  if (!details.isFile() && !details.isSymbolicLink()) {
    throw packagingError(
      "RUNTIME_CLOSURE_INCOMPLETE",
      safeRelativePath(root, path),
      "A runtime closure link target is not a regular file or directory.",
      "Regenerate the immutable Eve candidate with regular runtime files only.",
    );
  }
}

async function verifyRuntimeDockerTemplates(candidate: EveProjectBuildCandidate, root: string): Promise<void> {
  if (candidate.dockerSandbox === undefined) return;
  try {
    if (candidate.sandboxCache?.present !== true) throw new Error();
    await assertDockerTemplateLayout(root, candidate.dockerSandbox.templateKeys);
    const canary = candidate.dockerSandbox.canary;
    if (canary !== undefined && !isDeepStrictEqual(canary, await readDockerSandboxCanaryBuild(root, {
      providerVersion: canary.metadata.providerVersion, egress: candidate.dockerSandbox.egress,
    }))) throw new Error();
  } catch {
    throw packagingError(
      DOCKER_SANDBOX_POLICY_CODE,
      EVE_SANDBOX_CACHE_ROOT,
      "The immutable Docker Linux sandbox template inventory changed.",
      DOCKER_SANDBOX_REMEDIATION,
    );
  }
}

async function validateCandidateClosure(
  candidate: EveProjectBuildCandidate,
): Promise<RuntimeClosureCapture> {
  const generationRoot = resolve(candidate.generationRoot);
  const requestedSnapshotRoot = resolve(candidate.snapshotRoot);
  const canonicalGenerationRoot = await realpath(generationRoot).catch(() =>
    generationRoot
  );
  const snapshotRoot = await realpath(requestedSnapshotRoot).catch(() =>
    requestedSnapshotRoot
  );
  if (
    !isWithin(generationRoot, requestedSnapshotRoot) ||
    !isWithin(canonicalGenerationRoot, snapshotRoot) ||
    !isWithin(generationRoot, resolve(candidate.inputManifestPath))
  ) {
    throw packagingError(
      "RUNTIME_CLOSURE_INCOMPLETE",
      "candidate",
      "The validated Eve candidate points outside its Eden-owned generation.",
      "Pass the immutable candidate returned by the Eve snapshot/build boundary without changing its paths.",
    );
  }
  if (candidate.generatedOutput.entrypointPath !== ".output/server/index.mjs") {
    throw packagingError(
      "UNSUPPORTED_EVE_OUTPUT",
      "generated Eve entrypoint",
      "The runtime candidate does not identify the required .output/server/index.mjs artifact.",
      "Regenerate the Eve candidate with the project-local Eve/Nitro entrypoint at .output/server/index.mjs.",
    );
  }
  const outputRoot = join(snapshotRoot, ".output");
  const dependenciesRoot = join(snapshotRoot, "node_modules");
  const outputDetails = await lstat(outputRoot).catch(() => undefined);
  const dependencyDetails = await lstat(dependenciesRoot).catch(() => undefined);
  if (
    outputDetails === undefined ||
    !outputDetails.isDirectory() ||
    outputDetails.isSymbolicLink() ||
    dependencyDetails === undefined ||
    !dependencyDetails.isDirectory() ||
    dependencyDetails.isSymbolicLink()
  ) {
    throw packagingError(
      "RUNTIME_CLOSURE_INCOMPLETE",
      ".output/node_modules",
      "The validated Eve candidate is missing its generated output or project dependency closure.",
      "Regenerate the candidate and retain both .output and the installed runtime dependencies.",
    );
  }
  const entrypoint = join(outputRoot, candidate.generatedOutput.entrypointPath.slice(".output/".length));
  const entrypointDetails = await lstat(entrypoint).catch(() => undefined);
  if (
    entrypointDetails === undefined ||
    !entrypointDetails.isFile() ||
    entrypointDetails.isSymbolicLink()
  ) {
    throw packagingError(
      "UNSUPPORTED_EVE_OUTPUT",
      candidate.generatedOutput.entrypointPath,
      "The candidate does not retain the regular generated Eve/Nitro server entrypoint.",
      "Regenerate .output/server/index.mjs inside the immutable Eve candidate.",
    );
  }
  const eveBin = join(dependenciesRoot, ".bin/eve");
  const eveDetails = await lstat(eveBin).catch(() => undefined);
  const eveResolved = await realpath(eveBin).catch(() => undefined);
  if (
    eveDetails === undefined ||
    (!eveDetails.isFile() && !eveDetails.isSymbolicLink()) ||
    eveResolved === undefined ||
    !isWithin(snapshotRoot, resolve(eveResolved))
  ) {
    throw packagingError(
      "UNSUPPORTED_EVE_OUTPUT",
      "node_modules/.bin/eve",
      "The candidate does not retain a project-local Eve start executable inside its dependency tree.",
      "Retain the installed project-local Eve CLI and its start closure in the candidate.",
    );
  }
  const eveResolvedDetails = await lstat(eveResolved).catch(() => undefined);
  if (
    eveResolvedDetails === undefined ||
    !eveResolvedDetails.isFile() ||
    (eveResolvedDetails.mode & 0o111) === 0
  ) {
    throw packagingError(
      "UNSUPPORTED_EVE_OUTPUT",
      "node_modules/.bin/eve",
      "The candidate Eve start executable is not executable.",
      "Rebuild the project-local Eve dependency closure in the pinned builder.",
    );
  }
  const [output, dependencies] = await Promise.all([
    captureRuntimeTree(outputRoot, snapshotRoot, "output"),
    captureRuntimeTree(dependenciesRoot, snapshotRoot, "dependencies"),
  ]);
  const sandboxCacheRoot = join(snapshotRoot, EVE_SANDBOX_CACHE_ROOT);
  const sandboxCacheDetails = await lstat(sandboxCacheRoot).catch(() => undefined);
  await verifyRuntimeDockerTemplates(candidate, snapshotRoot);
  let sandbox: RuntimeClosureCapture["sandbox"];
  if (candidate.sandboxCache?.present === true) {
    if (
      sandboxCacheDetails === undefined ||
      !sandboxCacheDetails.isDirectory() ||
      sandboxCacheDetails.isSymbolicLink()
    ) {
      throw packagingError(
        "RUNTIME_CLOSURE_INCOMPLETE",
        EVE_SANDBOX_CACHE_ROOT,
        "The candidate records a prepared sandbox template but its tree is missing or not a regular directory.",
        "Regenerate the candidate so the isolated builder extracts .eve/sandbox-cache into the immutable snapshot.",
      );
    }
    const capturedSandbox = await captureRuntimeTree(
      sandboxCacheRoot,
      snapshotRoot,
      "sandbox-template",
    );
    const sandboxEvidence = capturedSandbox.files.map((file) => ({
      relativePath: file.path,
      sha256: file.sha256,
      byteLength: file.byteLength,
    }));
    const sandboxTotalBytes = capturedSandbox.files
      .filter((file) => !file.symbolicLink)
      .reduce((sum, file) => sum + file.byteLength, 0);
    if (
      capturedSandbox.files.length !== candidate.sandboxCache.fileCount ||
      sandboxTotalBytes !== candidate.sandboxCache.totalBytes ||
      sha256(jsonBytes(sandboxEvidence)) !== candidate.sandboxCache.outputDigest
    ) {
      throw packagingError(
        "SOURCE_RACE",
        EVE_SANDBOX_CACHE_ROOT,
        "The prepared sandbox template no longer matches the immutable candidate evidence.",
        "Discard the mixed-generation runtime candidate and rebuild from a quiescent snapshot.",
      );
    }
    sandbox = { digest: capturedSandbox.digest, files: capturedSandbox.files };
  } else if (sandboxCacheDetails !== undefined) {
    throw packagingError(
      "SOURCE_RACE",
      EVE_SANDBOX_CACHE_ROOT,
      "The candidate records no prepared sandbox template but the immutable snapshot contains one.",
      "Discard the mixed-generation runtime candidate and rebuild from a quiescent snapshot.",
    );
  }
  const entrypointBytes = await readRegularFile(entrypoint, snapshotRoot);
  const candidateOutputDigest = sha256(jsonBytes(
    output.files.map((file) => ({
      relativePath: file.path,
      sha256: file.sha256,
      byteLength: file.byteLength,
    })),
  ));
  if (
    entrypointBytes.sha256 !== candidate.generatedOutput.sha256 ||
    output.files.length !== candidate.generatedOutput.fileCount ||
    candidateOutputDigest !== candidate.generatedOutput.outputDigest
  ) {
    throw packagingError(
      "SOURCE_RACE",
      ".output",
      "The generated Eve output no longer matches the immutable candidate digest.",
      "Discard the mixed-generation runtime candidate and rebuild from a quiescent snapshot.",
    );
  }
  return {
    files: [...output.files, ...dependencies.files],
    nativeModules: dependencies.nativeModules,
    outputDigest: output.digest,
    dependencyDigest: dependencies.digest,
    digest: sha256(jsonBytes({
      outputDigest: output.digest,
      dependencyDigest: dependencies.digest,
    })),
    ...(sandbox === undefined ? {} : { sandbox }),
  };
}

export async function revalidateEveRuntimeCandidate(
  candidate: EveProjectBuildCandidate,
): Promise<EveRuntimeClosure> {
  const closure = await validateCandidateClosure(candidate);
  return {
    root: "/workspace/node_modules",
    outputDigest: closure.outputDigest,
    dependencyDigest: closure.dependencyDigest,
    digest: closure.digest,
    files: closure.files,
    nativeModules: closure.nativeModules,
    eveStartClosureRetained: true,
    builderOnlyMaterialExcluded: true,
    ...(closure.sandbox === undefined
      ? {}
      : {
        sandboxTemplate: {
          root: "/workspace/.eve/sandbox-cache" as const,
          digest: closure.sandbox.digest,
          files: closure.sandbox.files,
        },
      }),
  };
}

/**
 * Node's recursive fs.cp rewrites relative symbolic links into absolute links
 * that point back at the source tree. Map any copied absolute link onto the
 * equivalent path inside the runtime context so the copied closure stays
 * self-contained.
 */
async function rewriteContextLinks(
  sourceRoot: string,
  contextRoot: string,
): Promise<void> {
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true })
      .catch(() => []);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.isSymbolicLink()) continue;
      const text = await readlink(path).catch(() => undefined);
      if (text === undefined || !text.startsWith("/")) continue;
      const mapped = join(
        contextRoot,
        relative(resolve(sourceRoot), resolve(text)),
      );
      if (resolve(mapped) === resolve(text)) continue;
      const mappedDetails = await lstat(mapped).catch(() => undefined);
      if (mappedDetails === undefined) continue;
      await rm(path, { force: true });
      await symlink(relative(dirname(path), mapped), path);
    }
  };
  await walk(contextRoot);
}

async function writeRuntimeContext(
  candidate: EveProjectBuildCandidate,
  nodeImage: EveNodeImage,
  closure: RuntimeClosureCapture,
): Promise<{
  readonly runtimeContextPath: string;
  readonly dockerfilePath: string;
}> {
  const runtimeContextPath = join(candidate.generationRoot, "container/runtime-context");
  const dockerfilePath = join(candidate.generationRoot, "container/runtime.Dockerfile");
  const existing = await lstat(runtimeContextPath).catch(() => undefined);
  if (existing !== undefined) {
    throw packagingError(
      "ROOT_INVALID",
      "runtime-context",
      "The Eden-owned runtime context already exists and cannot be reused.",
      "Create a fresh immutable Eve generation before assembling a runtime image.",
    );
  }
  const runtimeContextParent = await assertFreshOwnedFilePath(
    runtimeContextPath,
    candidate.generationRoot,
    "runtime-context",
  );
  await mkdir(runtimeContextPath);
  const runtimeContextDetails = await lstat(runtimeContextPath).catch(() => undefined);
  const runtimeContextCanonical = await realpath(runtimeContextPath).catch(() => undefined);
  if (
    runtimeContextDetails === undefined ||
    !runtimeContextDetails.isDirectory() ||
    runtimeContextDetails.isSymbolicLink() ||
    runtimeContextCanonical === undefined ||
    !isWithin(runtimeContextParent, resolve(runtimeContextCanonical))
  ) {
    throw packagingError(
      "ROOT_INVALID",
      "runtime-context",
      "The Eden-owned runtime context could not be created as a regular contained directory.",
      "Create a fresh immutable Eve generation before assembling a runtime image.",
    );
  }
  try {
    await cp(
      join(candidate.snapshotRoot, ".output"),
      join(runtimeContextPath, ".output"),
      { recursive: true },
    );
    await cp(
      join(candidate.snapshotRoot, "node_modules"),
      join(runtimeContextPath, "node_modules"),
      { recursive: true },
    );
    const sandboxCacheSource = join(candidate.snapshotRoot, EVE_SANDBOX_CACHE_ROOT);
    const sandboxCacheContext = join(runtimeContextPath, EVE_SANDBOX_CACHE_ROOT);
    if (closure.sandbox !== undefined) {
      await cp(sandboxCacheSource, sandboxCacheContext, { recursive: true });
      await rewriteContextLinks(sandboxCacheSource, sandboxCacheContext);
    }
    const sourceEntries = await eveSnapshotSourceEntries(candidate.snapshotRoot);
    for (const entry of sourceEntries) {
      await cp(
        join(candidate.snapshotRoot, entry),
        join(runtimeContextPath, entry),
        { recursive: true },
      );
    }
    await verifyRuntimeDockerTemplates(candidate, runtimeContextPath);
    await rewriteContextLinks(
      join(candidate.snapshotRoot, "node_modules"),
      join(runtimeContextPath, "node_modules"),
    );
    await rewriteContextLinks(
      join(candidate.snapshotRoot, ".output"),
      join(runtimeContextPath, ".output"),
    );
    const copiedOutput = await captureRuntimeTree(
      join(runtimeContextPath, ".output"),
      runtimeContextPath,
      "output",
    );
    const copiedDependencies = await captureRuntimeTree(
      join(runtimeContextPath, "node_modules"),
      runtimeContextPath,
      "dependencies",
    );
    const copiedSandbox = closure.sandbox === undefined
      ? undefined
      : await captureRuntimeTree(
        sandboxCacheContext,
        runtimeContextPath,
        "sandbox-template",
      );
    if (
      copiedOutput.digest !== closure.outputDigest ||
      copiedDependencies.digest !== closure.dependencyDigest ||
      (closure.sandbox !== undefined && copiedSandbox?.digest !== closure.sandbox.digest)
    ) {
      throw packagingError(
        "SOURCE_RACE",
        "runtime context",
        "The copied runtime context does not match the validated immutable closure.",
        "Discard the mixed-generation runtime context and rebuild from a quiescent candidate.",
      );
    }
    const sandboxContextCopy = closure.sandbox === undefined
      ? ""
      : `COPY ${JSON.stringify([EVE_SANDBOX_CACHE_ROOT, `/candidate/${EVE_SANDBOX_CACHE_ROOT}`])}\n`;
    const sandboxImageCopy = closure.sandbox === undefined
      ? ""
      : `COPY --from=candidate ${JSON.stringify([`/candidate/${EVE_SANDBOX_CACHE_ROOT}`, `/workspace/${EVE_SANDBOX_CACHE_ROOT}`])}\n`;
    const sourceCopyLines = sourceEntries
      .map((entry) =>
        `COPY --from=candidate ${JSON.stringify([`/candidate/${entry}`, `/workspace/${entry}`])}`
      )
      .join("\n");
    const dockerfile = `# syntax=docker/dockerfile:1
FROM --platform=linux/amd64 ${imageReference(nodeImage)} AS candidate
WORKDIR /candidate
COPY .output /candidate/.output
COPY node_modules /candidate/node_modules
${sandboxContextCopy}${sourceEntries.map((entry) => `COPY ${JSON.stringify([entry, `/candidate/${entry}`])}`).join("\n")}

FROM --platform=linux/amd64 ${imageReference(nodeImage)} AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
ENV HOST=0.0.0.0 \\
    NITRO_HOST=0.0.0.0 \\
    PORT=8080 \\
    NITRO_PORT=8080 \\
    NODE_ENV=production \
    CBOR_NATIVE_ACCELERATION_DISABLED=true
COPY --from=candidate /candidate/.output /workspace/.output
COPY --from=candidate /candidate/node_modules /workspace/node_modules
${sandboxImageCopy}${sourceCopyLines}
EXPOSE 8080
ENTRYPOINT ["./node_modules/.bin/eve", "start", "--host", "0.0.0.0", "--port", "8080"]
`;
    const dockerignore = "";
    const dockerfileParent = await assertFreshOwnedFilePath(
      dockerfilePath,
      candidate.generationRoot,
      "runtime Dockerfile",
    );
    await writeFile(dockerfilePath, dockerfile, {
      flag: "wx",
      encoding: "utf8",
      mode: 0o600,
    });
    await verifyOwnedFilePath(
      dockerfilePath,
      candidate.generationRoot,
      dockerfileParent,
      "runtime Dockerfile",
    );
    const dockerignorePath = join(runtimeContextPath, ".dockerignore");
    const dockerignoreParent = await assertFreshOwnedFilePath(
      dockerignorePath,
      candidate.generationRoot,
      "runtime .dockerignore",
    );
    await writeFile(dockerignorePath, dockerignore, {
      flag: "wx",
      encoding: "utf8",
      mode: 0o600,
    });
    await verifyOwnedFilePath(
      dockerignorePath,
      candidate.generationRoot,
      dockerignoreParent,
      "runtime .dockerignore",
    );
    const forbiddenRuntimeConfigFile = (file: EveRuntimeClosureFile): boolean =>
      file.path.split("/").some((segment) =>
        segment.startsWith(".env") || segment === ".npmrc"
      );
    if (dockerfile.includes("RUNTIME_SECRET") ||
      closure.files.some(forbiddenRuntimeConfigFile)) {
      throw packagingError(
        "SECRET_EXCLUSION_FAILED",
        "runtime image context",
        "The generated runtime context contains forbidden runtime configuration material.",
        "Remove runtime values and package-manager credentials before image assembly.",
      );
    }
    return { runtimeContextPath, dockerfilePath };
  } catch (error: unknown) {
    if (
      !(await removeOwnedRuntimeContext(
        runtimeContextPath,
        candidate.generationRoot,
      ))
    ) {
      throw packagingError(
        "CLEANUP_UNVERIFIED",
        "runtime context",
        "The owned runtime context could not be removed with exact containment proof.",
        "Inspect only the recorded runtime context path; no broad filesystem cleanup was attempted.",
      );
    }
    throw error;
  }
}

async function removeOwnedRuntimeContext(
  runtimeContextPath: string,
  generationRoot: string,
): Promise<boolean> {
  let details: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    details = await lstat(runtimeContextPath);
  } catch (error: unknown) {
    return typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "ENOENT";
  }
  if (details === undefined) return true;
  if (!details.isDirectory() || details.isSymbolicLink()) return false;
  let canonical: string;
  let canonicalGenerationRoot: string;
  try {
    canonical = await realpath(runtimeContextPath);
    canonicalGenerationRoot = await realpath(generationRoot);
  } catch {
    return false;
  }
  if (
    canonical === undefined ||
    !isWithin(resolve(canonicalGenerationRoot), resolve(canonical))
  ) {
    return false;
  }
  try {
    await rm(runtimeContextPath, { recursive: true, force: false });
  } catch {
    return false;
  }
  try {
    await lstat(runtimeContextPath);
    return false;
  } catch (error: unknown) {
    return typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "ENOENT";
  }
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
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    DOCKER_CERT_PATH: process.env.DOCKER_CERT_PATH,
    DOCKER_TLS_VERIFY: process.env.DOCKER_TLS_VERIFY,
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    NO_PROXY: process.env.NO_PROXY,
    http_proxy: process.env.http_proxy,
    https_proxy: process.env.https_proxy,
    no_proxy: process.env.no_proxy,
  };
}

/**
 * Runs the Docker CLI. `environment` values reach the CLI process only, so
 * `--env NAME` arguments (names, never values) can forward runtime secrets
 * into a container without them touching argv, logs, or files. `--env-file
 * /dev/stdin` is not used: on Linux, Node's spawned stdin is a socket that
 * `/dev/stdin` cannot open.
 */
async function docker(
  state: DockerState,
  args: readonly string[],
  options: {
    readonly maxBuffer?: number;
    readonly environment?: Readonly<Record<string, string>>;
    readonly timeout?: number;
  } = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  if (state.assertPinned !== undefined) await state.assertPinned();
  const timeout = options.timeout ?? (state.hostArgs.length === 0 ? undefined : 10_000);
  return execFileAsync(state.command, [...state.hostArgs, ...args], {
    env: { ...options.environment, ...state.env },
    cwd: state.generationRoot,
    maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
    ...(timeout === undefined ? {} : { timeout }),
  });
}

/** Names that must keep the local Docker CLI's own values. */
const DOCKER_CLI_OWNED_VARIABLES = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT"];

function runtimeContainerEnvironment(
  request: EveRuntimeImageRequest,
): Readonly<Record<string, string>> {
  const callback = request.bootNetwork === undefined ? request.publicOrigin : "http://127.0.0.1:8080";
  return {
    ...HOST_ENVIRONMENT,
    ...(callback === undefined
      ? {}
      : { WORKFLOW_LOCAL_BASE_URL: callback }),
    ...(request.workflowWorld === "@moinulmoin/eden-world-cloudflare"
      ? {
          EDEN_WORLD_URL: `${request.publicOrigin ?? "http://localhost:8080"}/__eden/world/rpc`,
          EDEN_EVE_DEPLOYMENT_ID: `eden-smoke-${request.candidate.generationId}`,
          EDEN_EVE_RELEASE_ID: `eden-smoke-${request.candidate.generationId}`,
          CBOR_NATIVE_ACCELERATION_DISABLED: "true",
        }
      : {}),
  };
}

/**
 * Absolute `/workspace` sandbox-template paths recorded by `eve build` in the
 * compiled `sandbox-prepared-artifacts.json` manifest. The boot probe asserts
 * each recorded template exists inside the built image. Paths outside the
 * sandbox cache, or containing anything unsafe to interpolate into a single
 *-quoted shell word, are skipped (packaging validation already bounded the
 * tree; this is an end-to-end existence proof).
 */
async function eveSandboxTemplateBootPaths(
  candidate: EveProjectBuildCandidate,
): Promise<readonly string[]> {
  if (candidate.sandboxCache?.present !== true) return [];
  const bootPrefix = `/workspace/${EVE_SANDBOX_CACHE_ROOT}/`;
  const paths = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readFile(
        join(
          candidate.snapshotRoot,
          ".output/.eve/compile/sandbox-prepared-artifacts.json",
        ),
        "utf8",
      ),
    );
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || !("entries" in parsed)) {
    return [];
  }
  const entries = parsed.entries;
  if (!Array.isArray(entries)) return [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null || !("artifact" in entry)) {
      continue;
    }
    const artifact = entry.artifact;
    if (
      typeof artifact !== "object" ||
      artifact === null ||
      !("templateRootPath" in artifact) ||
      typeof artifact.templateRootPath !== "string"
    ) {
      continue;
    }
    const templateRootPath = artifact.templateRootPath;
    if (
      !templateRootPath.startsWith(bootPrefix) ||
      templateRootPath.slice(bootPrefix.length).length === 0 ||
      templateRootPath.slice(bootPrefix.length).split("/").includes("..") ||
      templateRootPath.includes("'") ||
      templateRootPath.includes("\\")
    ) {
      continue;
    }
    paths.add(templateRootPath);
  }
  return [...paths].sort();
}

function validateHealthTiming(timeoutMs: number, pollIntervalMs: number): void {
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isFinite(pollIntervalMs) ||
    pollIntervalMs <= 0
  ) {
    throw packagingError(
      "EVE_HEALTH_FAILED",
      "health deadline",
      "The Eve health probe requires finite positive timeout and polling intervals.",
      "Use a bounded positive health timeout and polling interval.",
    );
  }
}

async function recoverImageIdentity(state: DockerState): Promise<string | undefined> {
  const fromIid = await readFile(state.imageIdPath, "utf8")
    .then((value) => value.trim())
    .catch(() => "");
  if (IMAGE_ID_PATTERN.test(fromIid)) return fromIid;
  const listed = await docker(state, [
    "image",
    "ls",
    "--no-trunc",
    "--filter",
    `label=${state.imageLabel}`,
    "--format",
    "{{.ID}}",
  ]).catch(() => undefined);
  const matches = (listed?.stdout ?? "")
    .split(/\r?\n/u)
    .map((value) => value.trim())
    .filter((value) => IMAGE_ID_PATTERN.test(value));
  return matches.length === 1 ? matches[0] : undefined;
}

async function validateImageMetadata(
  state: DockerState,
  imageId: string,
): Promise<void> {
  const details = await docker(state, [
    "image",
    "inspect",
    imageId,
    "--format",
    "{{.Id}} {{.Os}} {{.Architecture}}",
  ]);
  const [actualId, os, architecture] = details.stdout.trim().split(/\s+/u);
  if (actualId !== imageId || os !== "linux" || architecture !== "amd64") {
    throw packagingError(
      "DOCKER_PLATFORM_BLOCKED",
      "linux/amd64 image",
      "The runtime image did not report the required Linux/amd64 identity.",
      "Use a Docker/OrbStack builder that can inspect a Linux/amd64 image before retaining it.",
    );
  }
  const entrypoint = await docker(state, [
    "image",
    "inspect",
    imageId,
    "--format",
    "{{json .Config.Entrypoint}}",
  ]);
  if (entrypoint.stdout.trim() !== JSON.stringify([...START_COMMAND])) {
    throw packagingError(
      "UNSUPPORTED_EVE_OUTPUT",
      "Container launch command",
      "The runtime image does not launch the project-local Eve start supervisor with the required host and port.",
      "Use ./node_modules/.bin/eve start --host 0.0.0.0 --port 8080 as the image entrypoint.",
    );
  }
  const workingDirectory = await docker(state, [
    "image",
    "inspect",
    imageId,
    "--format",
    "{{.Config.WorkingDir}}",
  ]);
  if (workingDirectory.stdout.trim() !== "/workspace") {
    throw packagingError(
      "UNSUPPORTED_EVE_OUTPUT",
      "Container working directory",
      "The runtime image does not use /workspace as its self-contained working directory.",
      "Build the runtime image with the generated Eve output and start closure under /workspace.",
    );
  }
  const environment = await docker(state, [
    "image",
    "inspect",
    imageId,
    "--format",
    "{{json .Config.Env}}",
  ]);
  let values: unknown;
  try {
    values = JSON.parse(environment.stdout.trim()) as unknown;
  } catch {
    throw packagingError(
      "DOCKER_PLATFORM_BLOCKED",
      "runtime environment",
      "The runtime image environment could not be inspected safely.",
      "Use a Docker builder that returns JSON image configuration metadata.",
    );
  }
  if (
    !Array.isArray(values) ||
    Object.entries(HOST_ENVIRONMENT).some(([name, value]) =>
      !values.includes(`${name}=${value}`)
    )
  ) {
    throw packagingError(
      "UNSUPPORTED_EVE_OUTPUT",
      "host environment",
      "The runtime image is missing one or more required host-owned Eve variables.",
      "Retain HOST, NITRO_HOST, PORT, NITRO_PORT, and NODE_ENV in the final image.",
    );
  }
  const history = await docker(state, ["history", "--no-trunc", imageId]);
  if (/(?:\.env|\.npmrc|credentials|secret|token|password)/iu.test(history.stdout)) {
    throw packagingError(
      "SECRET_EXCLUSION_FAILED",
      "image history",
      "The runtime image history contains a credential or runtime environment marker.",
      "Rebuild without runtime values, credentials, or secret-bearing Docker arguments.",
    );
  }
}

async function removeOwnedContainer(
  state: DockerState,
): Promise<boolean> {
  if (state.containerId === undefined) return true;
  if (state.probeContainer !== undefined) {
    await state.probeContainer.remove();
    return true;
  }
  let verified = true;
  await docker(state, ["stop", "--time", "5", state.containerId]).catch(() => {
    verified = false;
  });
  await docker(state, ["rm", "--force", state.containerId]).catch(() => {
    verified = false;
  });
  let remaining: { readonly stdout: string } | undefined;
  try {
    remaining = await docker(state, [
      "container",
      "inspect",
      state.containerId,
      "--format",
      "{{.Id}}",
    ]);
  } catch (error: unknown) {
    const stderr = typeof error === "object" &&
        error !== null &&
        "stderr" in error &&
        typeof (error as { readonly stderr?: unknown }).stderr === "string"
      ? (error as { readonly stderr: string }).stderr
      : "";
    if (!/(?:no such|not found|does not exist)/iu.test(stderr)) {
      verified = false;
    }
  }
  if (remaining !== undefined && remaining.stdout.trim().length > 0) {
    verified = false;
  }
  return verified;
}

/**
 * When the boot container has exited, that is the cause of whichever Docker
 * command or health poll failed next, so it is reported instead.
 */
async function exitedBootContainer(
  state: DockerState,
): Promise<EvePackagingError | undefined> {
  if (state.containerId === undefined) return undefined;
  const [status, exitCode] = await docker(state, [
    "inspect",
    state.containerId,
    "--format",
    "{{.State.Status}} {{.State.ExitCode}}",
  ]).then((result) => result.stdout.trim().split(" "), () => []);
  if (status !== "exited") return undefined;
  const output = state.probeContainer === undefined
    ? await docker(state, ["logs", "--tail", "20", state.containerId])
      .then((result) => `${result.stdout}${result.stderr}`.trim().slice(-600), () => "")
    : "";
  return packagingError(
    "EVE_HEALTH_FAILED",
    "eve start",
    `Eve exited with code ${exitCode} before it reported ready.${output.length === 0 ? "" : ` Its last output: ${output}`}`,
    state.probeContainer === undefined
      ? "Fix the startup error in Eve's output, then retry. A variable the project reads at startup must be in --env-file."
      : "Check Eve's startup configuration and the names in --env-file, then rerun preflight.",
  );
}

async function removeOwnedImage(
  state: DockerState,
): Promise<boolean> {
  if (!state.imageBuilt) return true;
  if (state.imageId === undefined) return false;
  const imageId = state.imageId;
  if (state.hostArgs.length > 0) {
    const label = "eden.eve.generation";
    return removeScopedEveDockerImage(
      (args) => docker(state, args), imageId, label, state.imageLabel.slice(label.length + 1),
    );
  }
  let verified = true;
  await docker(state, ["image", "rm", "--force", imageId]).catch(() => {
    verified = false;
  });
  let remaining: { readonly stdout: string } | undefined;
  try {
    remaining = await docker(state, [
      "image",
      "inspect",
      state.imageId,
      "--format",
      "{{.Id}}",
    ]);
  } catch (error: unknown) {
    const stderr = typeof error === "object" &&
        error !== null &&
        "stderr" in error &&
        typeof (error as { readonly stderr?: unknown }).stderr === "string"
      ? (error as { readonly stderr: string }).stderr
      : "";
    if (!/(?:no such|not found|does not exist)/iu.test(stderr)) {
      verified = false;
    }
  }
  if (remaining !== undefined && remaining.stdout.trim().length > 0) {
    verified = false;
  }
  return verified;
}

export async function discardEveRuntimeImage(
  request: EveRuntimeImageDiscardRequest,
): Promise<boolean> {
  if (
    !IMAGE_ID_PATTERN.test(request.imageId) ||
    !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(request.generationId)
  ) {
    return false;
  }
  const state: DockerState = {
    command: request.dockerCommand ?? "docker",
    env: request.dockerHost === undefined ? safeDockerEnvironment() : pinnedEveDockerEnvironment(),
    hostArgs: request.dockerHost === undefined ? [] : eveDockerHostArgs(request.dockerHost),
    ...(request.assertPinned === undefined ? {} : { assertPinned: request.assertPinned }),
    generationRoot: request.generationRoot,
    imageIdPath: join(request.generationRoot, "runtime-image-id"),
    imageLabel: `eden.eve.generation=${request.generationId}`,
    imageBuilt: true,
    imageId: request.imageId,
    containerId: undefined,
    imageRetained: true,
  };
  if (state.hostArgs.length > 0) return removeOwnedImage(state);
  let inspected: { readonly stdout: string };
  try {
    inspected = await docker(state, [
      "image",
      "inspect",
      request.imageId,
      "--format",
      "{{.Id}} {{index .Config.Labels \"eden.eve.generation\"}}",
    ]);
  } catch (error: unknown) {
    const stderr = typeof error === "object" &&
        error !== null &&
        "stderr" in error &&
        typeof (error as { readonly stderr?: unknown }).stderr === "string"
      ? (error as { readonly stderr: string }).stderr
      : "";
    return /(?:no such|not found|does not exist)/iu.test(stderr);
  }
  if (
    inspected.stdout.trim() !== `${request.imageId} ${request.generationId}`
  ) {
    return false;
  }
  return removeOwnedImage(state);
}

export function healthReady(value: unknown): boolean {
  if (value === "ready") return true;
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some((item) => healthReady(item));
  const record = value as Record<string, unknown>;
  if (
    record.ready === true ||
    record.healthy === true ||
    record.status === "ready" ||
    record.state === "ready" ||
    record.health === "ready"
  ) {
    return true;
  }
  return false;
}

async function pollEveHealth(
  port: number,
  timeoutMs: number,
  pollIntervalMs: number,
  fetchHealth: (
    url: string,
    init?: RequestInit,
  ) => Promise<Response>,
): Promise<void> {
  const url = `http://127.0.0.1:${port}${HEALTH_PATH}`;
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "unreachable";
  while (Date.now() <= deadline) {
    try {
      const response = await fetchHealth(url, {
        method: "GET",
        signal: AbortSignal.timeout(Math.max(1, Math.min(5000, timeoutMs))),
      });
      const body = await response.text();
      lastStatus = `${response.status}`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body) as unknown;
      } catch {
        parsed = body;
      }
      if (response.ok && healthReady(parsed)) return;
    } catch {
      lastStatus = "unreachable";
    }
    if (Date.now() + pollIntervalMs > deadline) break;
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, pollIntervalMs);
    });
  }
  throw packagingError(
    "EVE_HEALTH_FAILED",
    HEALTH_PATH,
    `The real Eve health route did not report ready before the bounded deadline (last status: ${lastStatus}).`,
    "Inspect the project-local eve start supervisor, Nitro child, sandbox prewarm, and Workflow World startup without replacing them with a synthetic listener.",
  );
}

function blockedResult(
  candidate: EveProjectBuildCandidate,
  error: EvePackagingError,
  cleanup: EveRuntimeCleanup,
  writtenPaths: readonly string[],
): EveRuntimeImageResult {
  return {
    schemaVersion: 1,
    worker: "eve-packaging-worker",
    operation: "runtime-image",
    status: "blocked",
    returnCode: error.code,
    deployable: false,
    candidate,
    image: null,
    runtime: null,
    cleanup,
    checks: [{
      id: error.code,
      status: "blocked",
      subject: error.subject,
      reason: error.message,
      remediation: error.remediation,
    }],
    candidateImageId: null,
    candidateImageRetainedLocally: false,
    writtenPaths,
    error: errorRecord(error),
  };
}

export async function buildEveRuntimeImage(
  request: EveRuntimeImageRequest,
): Promise<EveRuntimeImageResult> {
  const dockerCommand = request.dockerCommand ?? "docker";
  const timeoutMs = request.healthTimeoutMs ?? 30_000;
  const pollIntervalMs = request.healthPollIntervalMs ?? 100;
  const retainImage = request.retainImage ?? true;
  const writtenPaths: string[] = [];
  let imageIdentity: "exact" | "indeterminate" = "indeterminate";
  let imageRetained = false;
  let cleanupVerified = true;
  let containerRemoved = true;
  let bootContainerId: string | null = null;
  let runtimeContextPath: string | undefined;
  const state: DockerState = {
    command: dockerCommand,
    env: request.dockerHost === undefined ? safeDockerEnvironment() : pinnedEveDockerEnvironment(),
    hostArgs: request.dockerHost === undefined ? [] : ["--host", request.dockerHost],
    ...(request.assertPinned === undefined ? {} : { assertPinned: request.assertPinned }),
    generationRoot: request.candidate.generationRoot,
    imageIdPath: join(request.candidate.generationRoot, "runtime-image-id"),
    imageLabel: `eden.eve.generation=${request.candidate.generationId}`,
    imageBuilt: false,
    imageId: undefined,
    containerId: undefined,
    imageRetained: false,
  };
  try {
    if (request.candidate.dockerSandbox !== undefined && request.target !== "docker") {
      throw packagingError(
        "EVE_SANDBOX_PROVIDER",
        EVE_SANDBOX_CACHE_ROOT,
        "The runtime target does not support the EdenDockerSandbox provider.",
        "Select explicit JustBash as described in docs/deploy.md, then retry eden preflight.",
      );
    }
    if (request.candidate.dockerSandbox !== undefined && request.sandboxCanaryExec !== undefined && request.candidate.dockerSandbox.canary === undefined) {
      throw packagingError(DOCKER_SANDBOX_POLICY_CODE, "compiled root canary", "The internal Docker runtime requires a materialized compiler-selected root binding.", DOCKER_SANDBOX_REMEDIATION);
    }
    if (request.candidate.dockerSandbox?.canary !== undefined && request.sandboxCanaryExec === undefined) {
      throw packagingError("EVE_DOCKER_SANDBOX_PROBE", "compiled root canary", "The disposable runtime has no bounded compiled-root dry-load executor.", DOCKER_SANDBOX_PROBE_REMEDIATION);
    }
    const { dockerHost, bootNetwork, bootPostgresUrl, bootProbeEvidence } = request;
    if (dockerHost !== undefined) eveDockerHostArgs(dockerHost);
    const scopedBoot = bootNetwork !== undefined && bootPostgresUrl !== undefined && bootProbeEvidence !== undefined;
    if (
      (bootNetwork !== undefined || bootPostgresUrl !== undefined || bootProbeEvidence !== undefined ||
        (dockerHost !== undefined && request.workflowWorld === "@workflow/world-postgres")) &&
      (!scopedBoot || dockerHost === undefined || request.workflowWorld !== "@workflow/world-postgres")
    ) {
      throw packagingError(
        "DOCKER_PLATFORM_BLOCKED",
        "Docker probe scope",
        "The scoped runtime boot requires a local socket, an exact private network, disposable Postgres, and probe evidence.",
        "Run Docker preflight with a disposable Postgres sidecar.",
      );
    }
    const runProbeDocker: Parameters<typeof createEveDockerProbeContainer>[0] = (args, options) =>
      docker(state, args, options);
    validateHealthTiming(timeoutMs, pollIntervalMs);
    if (request.hostRequirements === undefined) {
      throw packagingError(
        "UNSUPPORTED_HOST_REQUIREMENT",
        "host requirements",
        "The Eve project host requirements were not proven for the runtime image.",
        "Provide an explicit host-capability result for Linux/amd64, World, sandbox, process, network, and disposable storage behavior.",
      );
    }
    validateEveHostRequirements(request.hostRequirements);
    const closure = await validateCandidateClosure(request.candidate);
    const context = await writeRuntimeContext(
      request.candidate,
      request.nodeImage,
      closure,
    );
    runtimeContextPath = context.runtimeContextPath;
    writtenPaths.push(context.runtimeContextPath, context.dockerfilePath);
    await docker(state, ["version", "--format", "{{.Server.Version}}"]);
    const buildArgs = await eveDockerBuildArgs(state.command, {
      env: state.env,
      cwd: state.generationRoot,
    }, state.hostArgs);
    state.imageBuilt = true;
    await docker(state, [
      ...buildArgs,
      "--platform=linux/amd64",
      "--file",
      context.dockerfilePath,
      "--iidfile",
      state.imageIdPath,
      "--label",
      state.imageLabel,
      context.runtimeContextPath,
    ], state.hostArgs.length === 0 ? {} : { timeout: 900_000 });
    const postBuildOutput = await captureRuntimeTree(
      join(context.runtimeContextPath, ".output"),
      context.runtimeContextPath,
      "output",
    );
    const postBuildDependencies = await captureRuntimeTree(
      join(context.runtimeContextPath, "node_modules"),
      context.runtimeContextPath,
      "dependencies",
    );
    await verifyRuntimeDockerTemplates(request.candidate, context.runtimeContextPath);
    const postBuildSandbox = closure.sandbox === undefined
      ? undefined
      : await captureRuntimeTree(
        join(context.runtimeContextPath, EVE_SANDBOX_CACHE_ROOT),
        context.runtimeContextPath,
        "sandbox-template",
      );
    if (
      postBuildOutput.digest !== closure.outputDigest ||
      postBuildDependencies.digest !== closure.dependencyDigest ||
      (closure.sandbox !== undefined && postBuildSandbox?.digest !== closure.sandbox.digest)
    ) {
      throw packagingError(
        "SOURCE_RACE",
        "runtime context",
        "The runtime context changed while the immutable Linux/amd64 image was being built.",
        "Discard the mixed-generation runtime image and rebuild from a quiescent candidate.",
      );
    }
    state.imageId = await recoverImageIdentity(state);
    if (state.imageId === undefined) {
      throw packagingError(
        "CLEANUP_UNVERIFIED",
        "runtime image identity",
        "The runtime image build completed but its immutable identity could not be recovered.",
        "Use a Docker/OrbStack builder that preserves an iidfile or one exact generation label; cleanup is indeterminate and no broad image deletion was attempted.",
      );
    }
    imageIdentity = "exact";
    await validateImageMetadata(state, state.imageId);
    const containerName = `eden-eve-boot-${request.candidate.generationId}`;
    const collectedEnvironment = request.runtimeInjection === undefined
      ? runtimeContainerEnvironment(request)
      : await request.runtimeInjection.runLocal({
        cwd: request.candidate.generationRoot,
        hostEnvironment: runtimeContainerEnvironment(request),
        run: (startRequest) => startRequest.env,
      });
    const runtimeEnvironment = scopedBoot
      ? { ...collectedEnvironment, WORKFLOW_POSTGRES_URL: bootPostgresUrl }
      : collectedEnvironment;
    if (request.runtimeInjection !== undefined) {
      const collision = Object.keys(runtimeEnvironment).find((name) =>
        DOCKER_CLI_OWNED_VARIABLES.includes(name) ||
        /^(DOCKER_|BUILDKIT_|BUILDX_|COMPOSE_|LD_|DYLD_)/u.test(name) ||
        (scopedBoot &&
          /^(?:DOCKER(?:_|$)|BUILDKIT(?:_|$)|BUILDX(?:_|$)|COMPOSE(?:_|$)|LD_|DYLD_|LC_|XDG_|GO(?:DEBUG|ROOT|MAXPROCS|MEMLIMIT|GC)$|HTTPS?_PROXY$|ALL_PROXY$|NO_PROXY$|SSL_CERT_(?:FILE|DIR)$|LANG$|TMPDIR$|NODE_OPTIONS$)/iu.test(name))
      );
      if (collision !== undefined) {
        throw packagingError(
          "DOCKER_PLATFORM_BLOCKED",
          "runtime variable name",
          `The runtime variable ${collision} would replace the local Docker CLI's own ${collision}.`,
          `Rename ${collision} in --env-file; ${DOCKER_CLI_OWNED_VARIABLES.join(", ")} are reserved for the local Docker CLI.`,
        );
      }
    }
    // Create, then start: the container ID is recorded before anything can
    // fail to start, so every failure path removes it. Docker picks the free
    // host port, so concurrent builds on one Docker host never collide.
    if (scopedBoot) {
      await bootstrapEveDockerPostgresProbe(runProbeDocker, state.imageId, bootNetwork, bootPostgresUrl, bootProbeEvidence);
      state.probeContainer = await createEveDockerProbeContainer(
        runProbeDocker, bootNetwork, state.imageId, bootProbeEvidence, "runtime-boot", ["--label", state.imageLabel], [], runtimeEnvironment,
      );
      state.containerId = state.probeContainer.id;
    } else {
      const created = await docker(
        state,
        [
          "create",
          "--name",
          containerName,
          "--label",
          state.imageLabel,
          "--publish",
          `127.0.0.1::${INTERNAL_PORT}`,
          ...(request.runtimeInjection === undefined
            ? Object.entries(runtimeEnvironment).flatMap(([name, value]) => [
              "--env",
              `${name}=${value}`,
            ])
            : Object.keys(runtimeEnvironment).flatMap((name) => ["--env", name])),
          state.imageId,
        ],
        request.runtimeInjection === undefined
          ? {}
          : { environment: runtimeEnvironment },
      );
      if (created.stdout.trim().length === 0) {
        throw packagingError(
          "DOCKER_PLATFORM_BLOCKED",
          "boot container identity",
          "The Docker runtime did not return an owned boot-container identity.",
          "Use a Docker/OrbStack runtime that returns a stable container ID for exact lifecycle cleanup.",
        );
      }
      state.containerId = created.stdout.trim();
    }
    bootContainerId = state.containerId;
    await docker(state, ["start", state.containerId]);
    const healthPort = scopedBoot ? INTERNAL_PORT : /^127\.0\.0\.1:(\d+)$/mu.exec(
      (await docker(state, ["port", state.containerId, `${INTERNAL_PORT}/tcp`])).stdout,
    )?.[1];
    if (healthPort === undefined) {
      throw packagingError(
        "DOCKER_PLATFORM_BLOCKED",
        "boot container port",
        "The Docker runtime did not report the local port it published for the Eve health check.",
        "Use a local Docker or OrbStack runtime that publishes container ports on 127.0.0.1, then retry.",
      );
    }
    const processTree = await docker(state, ["top", state.containerId]);
    if (
      !processTree.stdout.includes("eve") ||
      !processTree.stdout.includes("start") ||
      !processTree.stdout.includes("--host") ||
      !processTree.stdout.includes("0.0.0.0") ||
      !processTree.stdout.includes("--port") ||
      !processTree.stdout.includes("8080")
    ) {
      throw packagingError(
        "UNSUPPORTED_EVE_OUTPUT",
        "eve start process",
        "The booted image process is not the project-local Eve start supervisor.",
        "Start the image with ./node_modules/.bin/eve start --host 0.0.0.0 --port 8080.",
      );
    }
    await docker(state, [
      "exec",
      state.containerId,
      "sh",
      "-ceu",
      "test -f /workspace/.output/server/index.mjs && test -x /workspace/node_modules/.bin/eve",
    ]);
    if (request.candidate.dockerSandbox !== undefined && closure.sandbox !== undefined) {
      await docker(state, [
        "exec",
        state.containerId,
        "sh",
        "-ceu",
        closure.sandbox.files.map(({ sha256, path }) =>
          `printf '%s  %s\\n' '${sha256}' '/workspace/${path}' | sha256sum -c --status`).join(" && "),
      ]);
      const canary = request.candidate.dockerSandbox.canary;
      if (canary !== undefined && request.sandboxCanaryExec !== undefined) {
        const verdict = await runDockerSandboxCanary(request.sandboxCanaryExec, state.containerId, { version: 1, stage: "dry-load", build: canary })
          .catch(() => undefined);
        if (verdict?.ok !== true || verdict.cleanup !== "not-opened") {
          throw packagingError("EVE_DOCKER_SANDBOX_PROBE", "compiled root canary", "The captured Eve root sandbox binding could not be dry-loaded in the disposable runtime.", DOCKER_SANDBOX_PROBE_REMEDIATION);
        }
      }
    } else {
      const sandboxTemplatePaths = await eveSandboxTemplateBootPaths(request.candidate);
      if (sandboxTemplatePaths.length > 0) {
        await docker(state, [
          "exec",
          state.containerId,
          "sh",
          "-ceu",
          sandboxTemplatePaths.map((path) => `test -d '${path}'`).join(" && "),
        ]);
      }
    }
    await docker(state, [
      "exec",
      state.containerId,
      "sh",
      "-ceu",
      "set -o noglob; status=0; for module in $(find /workspace/node_modules -type f -name '*.node' -not -path '*cbor-extract*'); do if ldd \"$module\" 2>&1 | grep -q 'not found'; then echo \"unloadable native module: $module\" >&2; status=1; fi; done; exit $status",
    ]);
    if (request.workflowWorld === "@workflow/world-postgres") {
      // The Postgres World ships an idempotent setup binary (drizzle
      // `migrate()` plus graphile-worker `workerUtils.migrate()`; both skip
      // already-applied work) that must run once per database before Eve
      // consumes the schema. Running it inside the disposable boot
      // container, before health and publish, exercises the exact deployed
      // node_modules against the env-file URL. `docker exec` inherits the
      // environment the container booted with, so the URL never appears in
      // argv, logs, or the image.
      try {
        if (!scopedBoot) {
          await docker(state, [
            "exec",
            state.containerId,
            "./node_modules/.bin/bootstrap",
          ]);
        }
        await docker(state, [
          "exec",
          state.containerId,
          "sh",
          "-ceu",
          "cd node_modules/@workflow/world-postgres && node -e \"const {encode,decode}=require('cbor-x');if(decode(encode({ok:true})).ok!==true)process.exit(1)\"",
        ]);
      } catch {
        throw packagingError(
          "WORLD_MIGRATION_FAILED",
          "@workflow/world-postgres setup",
          "The Postgres World schema migration or cbor-x codec check failed inside the disposable Eve container.",
          "Confirm WORKFLOW_POSTGRES_URL in --env-file is the direct, unpooled database URL reachable from this machine, then retry; the migration is idempotent.",
        );
      }
    }
    const healthContainerId = state.containerId;
    await pollEveHealth(
      Number(healthPort),
      timeoutMs,
      pollIntervalMs,
      scopedBoot
        ? async (url) => {
          const { stdout } = await runProbeDocker([
            "exec", healthContainerId, "node", "-e",
            "fetch(process.argv[1],{signal:AbortSignal.timeout(1000)}).then(async r=>console.log(JSON.stringify([r.status,await r.text()]))).catch(()=>process.exit(1))",
            url,
          ], { timeout: Math.min(5000, timeoutMs) });
          const [status, body] = JSON.parse(stdout) as [number, string];
          return new Response(body, { status });
        }
        : request.fetchHealth ?? fetch,
    );
    await docker(state, [
      "exec",
      state.containerId,
      "sh",
      "-ceu",
      "awk '$2 ~ /^00000000:1F90/ { found=1 } END { exit found ? 0 : 1 }' /proc/net/tcp /proc/net/tcp6",
    ]);
    if (!scopedBoot) imageRetained = retainImage;
    state.imageRetained = retainImage;
    const sandboxTemplate = closure.sandbox === undefined
      ? undefined
      : {
        root: "/workspace/.eve/sandbox-cache" as const,
        digest: closure.sandbox.digest,
        files: closure.sandbox.files,
      };
    try {
      containerRemoved = await removeOwnedContainer(state);
    } finally {
      state.containerId = undefined;
    }
    cleanupVerified = containerRemoved;
    if (!cleanupVerified) {
      throw packagingError(
        "CLEANUP_UNVERIFIED",
        "boot container",
        "The owned Eve boot container could not be stopped and verified absent.",
        "Inspect only the recorded boot-container identity; no broad Docker cleanup was attempted.",
      );
    }
    if (!retainImage) {
      cleanupVerified = (await removeOwnedImage(state)) && cleanupVerified;
      if (!cleanupVerified) {
        throw packagingError(
          "CLEANUP_UNVERIFIED",
          "runtime image",
          "The disposable Eve runtime image could not be removed and verified absent.",
          "Inspect only the recorded runtime image identity; no broad Docker cleanup was attempted.",
        );
      }
    }
    const contextRemoved = await removeOwnedRuntimeContext(
      context.runtimeContextPath,
      request.candidate.generationRoot,
    );
    if (!contextRemoved) {
      throw packagingError(
        "CLEANUP_UNVERIFIED",
        "runtime context",
        "The owned runtime context could not be removed with exact containment proof.",
        "Inspect only the recorded runtime context path; no broad filesystem cleanup was attempted.",
      );
    }
    runtimeContextPath = undefined;
    const runtimeManifestPath = join(request.candidate.generationRoot, "runtime-image-manifest.json");
    await writeFile(runtimeManifestPath, `${JSON.stringify({
      version: 1,
      generationId: request.candidate.generationId,
      platform: "linux/amd64",
      imageId: state.imageId,
      imageDigest: state.imageId,
      launchCommand: START_COMMAND,
      ...(request.publicOrigin === undefined
        ? {}
        : { publicOrigin: request.publicOrigin }),
      applicationArtifact: request.candidate.generatedOutput.entrypointPath,
      runtimeClosure: {
        files: closure.files,
        nativeModules: closure.nativeModules,
        outputDigest: closure.outputDigest,
        dependencyDigest: closure.dependencyDigest,
        digest: closure.digest,
        ...(sandboxTemplate === undefined ? {} : { sandboxTemplate }),
      },
      health: {
        method: "GET",
        path: HEALTH_PATH,
        status: "ready",
      },
      hostEnvironment: HOST_ENVIRONMENT,
      durableLocalFilesystemClaim: false,
    })}\n`, { flag: "wx", encoding: "utf8", mode: 0o600 });
    writtenPaths.push(runtimeManifestPath, state.imageIdPath);
    const image: EveRuntimeImage = {
      dockerfilePath: context.dockerfilePath,
      runtimeContextPath: context.runtimeContextPath,
      platform: "linux/amd64",
      builderImage: imageReference(request.nodeImage),
      runtimeImage: imageReference(request.nodeImage),
      imageId: state.imageId,
      imageReference: state.imageId,
      imageDigest: state.imageId,
      launchCommand: START_COMMAND,
      workingDirectory: "/workspace",
      hostEnvironment: HOST_ENVIRONMENT,
      ...(request.publicOrigin === undefined
        ? {}
        : { publicOrigin: request.publicOrigin }),
      generatedOutput: request.candidate.generatedOutput,
      runtimeClosure: {
        root: "/workspace/node_modules",
        outputDigest: closure.outputDigest,
        dependencyDigest: closure.dependencyDigest,
        digest: closure.digest,
        files: closure.files,
        nativeModules: closure.nativeModules,
        eveStartClosureRetained: true,
        builderOnlyMaterialExcluded: true,
        ...(sandboxTemplate === undefined ? {} : { sandboxTemplate }),
      },
    };
    imageRetained = retainImage;
    return {
      schemaVersion: 1,
      worker: "eve-packaging-worker",
      operation: "runtime-image",
      status: "ready",
      returnCode: "EVE_PACKAGE_READY",
      deployable: true,
      candidate: request.candidate,
      image,
      runtime: {
        listenHost: "0.0.0.0",
        listenPort: INTERNAL_PORT,
        healthMethod: "GET",
        healthPath: HEALTH_PATH,
        healthStatus: "ready",
        healthVerified: true,
        healthVerifiedAt: new Date().toISOString(),
        durableLocalFilesystemClaim: false,
      },
      cleanup: {
        bootContainerId,
        bootContainerRemoved: true,
        imageIdentity,
        imageRetained: imageRetained,
        verified: cleanupVerified,
      },
      checks: [
        {
          id: "VAL-BUILD-005",
          status: "pass",
          subject: "runtime image",
          reason: "The runtime image reports Linux/amd64 and contains the generated Eve output and runtime closure.",
          remediation: null,
        },
        {
          id: "VAL-BUILD-006",
          status: "pass",
          subject: "eve start",
          reason: "The actual boot process is the project-local Eve start supervisor with host 0.0.0.0 and port 8080.",
          remediation: null,
        },
        {
          id: "VAL-BUILD-007",
          status: "pass",
          subject: "host requirements",
          reason: "World, sandbox, process, network, architecture, and disposable-storage requirements are supported.",
          remediation: null,
        },
      ],
      candidateImageId: state.imageId,
      candidateImageRetainedLocally: imageRetained,
      writtenPaths,
      error: null,
    };
  } catch (thrown: unknown) {
    let probeError = thrown instanceof EveDockerPostgresError ? thrown : undefined;
    const exited = probeError === undefined ? await exitedBootContainer(state) : undefined;
    if (runtimeContextPath !== undefined) {
      const contextRemoved = await removeOwnedRuntimeContext(
        runtimeContextPath,
        request.candidate.generationRoot,
      );
      cleanupVerified = contextRemoved && cleanupVerified;
      runtimeContextPath = undefined;
    }
    if (state.containerId !== undefined) {
      try {
        containerRemoved = await removeOwnedContainer(state);
      } catch (error: unknown) {
        if (!(error instanceof EveDockerPostgresError)) throw error;
        probeError = error;
      }
      state.containerId = undefined;
      if (state.probeContainer !== undefined) cleanupVerified = containerRemoved && cleanupVerified;
    }
    if (probeError?.code === "CLEANUP_UNVERIFIED") {
      containerRemoved = false;
      cleanupVerified = false;
    }
    const error = probeError === undefined ? exited ?? thrown : packagingError(
      probeError.code === "CLEANUP_UNVERIFIED" ? "CLEANUP_UNVERIFIED" : "WORLD_MIGRATION_FAILED",
      "Docker Postgres probe",
      probeError.message,
      probeError.remediation,
    );
    if (!imageRetained && state.imageBuilt) {
      if (state.imageId === undefined) {
        state.imageId = await recoverImageIdentity(state);
        if (state.imageId === undefined) {
          cleanupVerified = false;
        } else {
          imageIdentity = "exact";
          cleanupVerified = (await removeOwnedImage(state)) && cleanupVerified;
        }
      } else {
        cleanupVerified = (await removeOwnedImage(state)) && cleanupVerified;
      }
    }
    if (request.dockerHost !== undefined && !cleanupVerified && !(error instanceof EvePackagingError)) {
      return blockedResult(request.candidate, packagingError(
        "CLEANUP_UNVERIFIED",
        "owned Docker resources",
        "Owned runtime-image resources could not be verified absent.",
        "Inspect only the recorded image and boot-container identities; no broad Docker cleanup was attempted.",
      ), { bootContainerId, bootContainerRemoved: containerRemoved, imageIdentity, imageRetained, verified: false }, writtenPaths);
    }
    const cleanup = {
      bootContainerId,
      bootContainerRemoved: containerRemoved,
      imageIdentity,
      imageRetained,
      verified: cleanupVerified,
    } as const;
    if (error instanceof EvePackagingError) {
      if (error.code === "CLEANUP_UNVERIFIED" || !cleanupVerified) {
        return blockedResult(
          request.candidate,
          error.code === "CLEANUP_UNVERIFIED"
            ? error
            : packagingError(
              "CLEANUP_UNVERIFIED",
              "owned Docker resources",
              "Owned runtime-image resources could not be verified absent.",
              "Inspect only the recorded image and boot-container identities; no broad Docker cleanup was attempted.",
            ),
          cleanup,
          writtenPaths,
        );
      }
      return blockedResult(request.candidate, error, cleanup, writtenPaths);
    }
    const stderrText =
      typeof (error as { readonly stderr?: unknown }).stderr === "string"
        ? (error as { readonly stderr?: unknown }).stderr as string
        : "";
    const fallback = packagingError(
      "DOCKER_PLATFORM_BLOCKED",
      "runtime image",
      request.dockerHost === undefined && error instanceof Error && error.message.length > 0
        ? `The Linux/amd64 Eve runtime image could not be built or inspected safely: ${(stderrText.trim() || error.message).slice(-600)}`
        : "The Linux/amd64 Eve runtime image could not be built or inspected safely.",
      request.dockerHost === undefined
        ? "Fix the error at the end of this message, then retry. Docker or OrbStack must be able to build and run linux/amd64 images."
        : "Check that the selected Docker engine can build and run linux/amd64 images, then rerun preflight.",
    );
    return blockedResult(request.candidate, fallback, cleanup, writtenPaths);
  }
}

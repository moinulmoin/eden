import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { EveCliExecutionRequest } from "./eve.js";
import { DOCKER_SANDBOX_POLICY_CODE, type EveSandboxBuildPolicy } from "./eve-docker-sandbox-build.js";
import {
  buildEveProjectSnapshot,
  checkEveSandboxProvider,
  checkEveVersion,
  createDockerEveProjectBuilder,
  parseEveRelease,
  revalidateEveProjectCandidateInputs,
  EvePackagingError,
  IMAGE_ID_PATTERN,
  type EveNodeImage,
  type EvePackagingCheck,
  type EveProjectBuildCandidate,
  type EveProjectPackagingResult,
  type EveRuntimeConfigExclusion,
} from "./eve-packaging.js";
import {
  buildEveRuntimeImage,
  revalidateEveRuntimeCandidate,
  validateEveHostRequirements,
  type EveHostRequirements,
  type EveRuntimeImageRequest,
} from "./eve-runtime-image.js";
import {
  EveRuntimeConfigError,
  prepareEveRuntimeInjection,
  type EveRuntimeConfig,
  type EveRuntimeInjection,
} from "./eve-runtime-config.js";
import { blockedAfterFailure, check, eveProgress } from "./eve-checks.js";
import type {
  EvePreflightCandidate,
  EvePreflightCheck,
  EvePreflightOptions,
  EvePreflightRuntimeEvidence,
  EvePreflightRuntimeRunnerRequest,
  EvePreflightWarning,
} from "./eve-control-plane.js";

export const DEFAULT_EVE_HOST_REQUIREMENTS: EveHostRequirements = Object.freeze({
  architecture: "linux/amd64",
  world: "supported",
  sandbox: "supported",
  privileged: false,
  devices: "none",
  kernel: "supported",
  network: "supported",
  durableLocalFilesystem: false,
});

export const DEFAULT_EVE_NODE_IMAGE: EveNodeImage = Object.freeze({
  reference: "node:24.17.0-bookworm-slim",
  digest: "sha256:862263c612aa437e3037674b85419622a9d93bff80aa1eee5398dfe686375532",
});

function mapPackagingCheck(value: EvePackagingCheck): EvePreflightCheck {
  const id = (() => {
    if (value.id.startsWith("VAL-")) return value.id;
    switch (value.id) {
      case "ROOT_INVALID":
        return "VAL-CLI-004";
      case "UNSUPPORTED_TOOLCHAIN":
      case "DEPENDENCY_AMBIGUITY":
        return "VAL-BUILD-001";
      case "SOURCE_RACE":
        return "VAL-CROSS-004";
      case "EVE_BUILD_FAILED":
      case "UNSUPPORTED_EVE_OUTPUT":
        return "VAL-BUILD-004";
      case "SECRET_EXCLUSION_FAILED":
        return "VAL-SEC-003";
      case "DOCKER_PLATFORM_BLOCKED":
        return "VAL-BUILD-005";
      case "EVE_ENV_FILE_SOURCE_ALIAS":
      case "EVE_SANDBOX_PROVIDER":
      case DOCKER_SANDBOX_POLICY_CODE:
        return value.id;
      default:
        return `EVE-${value.id}`;
    }
  })();
  return check(
    id,
    value.status === "pass" ? "passed" : "failed",
    value.reason,
    value.remediation ?? undefined,
  );
}

/**
 * Path, inside the built snapshot, of the manifest `eve build` writes with the
 * resolved agent configuration. `config.experimental.workflow.world` is the
 * field Eve itself resolves at build time; absent/`local`/
 * `@workflow/world-local` mean Eve's container-local default World.
 */
export const EVE_COMPILED_MANIFEST_PATH =
  ".output/.eve/compile/compiled-agent-manifest.json";

export async function readCompiledWorldSpecifier(
  candidate: EveProjectBuildCandidate,
): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(
      await readFile(
        join(candidate.snapshotRoot, EVE_COMPILED_MANIFEST_PATH),
        "utf8",
      ),
    ) as unknown;
    const world = (
      manifest as {
        readonly config?: {
          readonly experimental?: {
            readonly workflow?: { readonly world?: unknown };
          };
        };
      } | null
    )?.config?.experimental?.workflow?.world;
    return typeof world === "string" ? world : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads authored schedules out of the compiled manifest `eve build` writes.
 * Root `schedules` covers file and extension-mounted schedules; declared
 * subagents cannot carry schedules, so only the root array is consulted.
 */
export async function readCompiledSchedules(
  candidate: EveProjectBuildCandidate,
): Promise<readonly { readonly name: string; readonly cron: string }[]> {
  try {
    const manifest = JSON.parse(
      await readFile(
        join(candidate.snapshotRoot, EVE_COMPILED_MANIFEST_PATH),
        "utf8",
      ),
    ) as unknown;
    const schedules = (
      manifest as {
        readonly schedules?: readonly {
          readonly name?: unknown;
          readonly cron?: unknown;
        }[];
      } | null
    )?.schedules;
    if (!Array.isArray(schedules)) return [];
    return schedules.flatMap((schedule) =>
      typeof schedule.name === "string" && typeof schedule.cron === "string"
        ? [{ name: schedule.name, cron: schedule.cron }]
        : []);
  } catch {
    return [];
  }
}

/**
 * Mirrors Eve's own `assertWorkflowWorldCompatibility`
 * (dist/src/internal/workflow/world-compatibility.js): Eve derives the
 * expected Workflow line from its installed manifest's `@workflow/core`
 * dependency, reads the selected World's manifest for a `@workflow/core` or
 * `@workflow/world` dependency, and fails only on a definite line mismatch —
 * different major, or both prerelease tags present and different.
 */
function parseWorkflowVersionLine(
  range: string,
): { readonly major: number; readonly prereleaseTag?: string } | undefined {
  const match =
    /(\d+)\.(?:\d+|x|\*)(?:\.(?:\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?/u.exec(
      range.trim(),
    );
  if (match === null) return undefined;
  const major = Number(match[1]);
  if (!Number.isInteger(major)) return undefined;
  return {
    major,
    ...(match[2] === undefined
      ? {}
      : { prereleaseTag: match[2].split(".")[0] }),
  };
}

export async function readInstalledManifest(
  snapshotRoot: string,
  packageName: string,
): Promise<
  | {
    readonly version?: string;
    readonly eden?: { readonly capabilities?: { readonly deploymentAffinity?: boolean; readonly worldRpcAuth?: boolean; readonly atomicStartHook?: boolean } };
    readonly devDependencies?: Readonly<Record<string, string>>;
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly peerDependencies?: Readonly<Record<string, string>>;
  }
  | undefined
> {
  try {
    return JSON.parse(
      await readFile(
        join(snapshotRoot, "node_modules", packageName, "package.json"),
        "utf8",
      ),
    ) as {
      readonly version?: string;
      readonly eden?: { readonly capabilities?: { readonly deploymentAffinity?: boolean; readonly worldRpcAuth?: boolean; readonly atomicStartHook?: boolean } };
      readonly devDependencies?: Readonly<Record<string, string>>;
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly peerDependencies?: Readonly<Record<string, string>>;
    };
  } catch {
    return undefined;
  }
}

/**
 * Eve `1.0.0-rc.6` and later refuse to start a session unless the World
 * admits start Hooks atomically; earlier prereleases of 1.0.0 do not ask.
 */
function eveRequiresAtomicStartHook(version: unknown): boolean {
  const release = parseEveRelease(version);
  if (release === null) return false;
  const [major, minor, patch, prerelease] = release;
  if (major !== 1 || minor !== 0 || patch !== 0) return major >= 1;
  if (prerelease === undefined) return true;
  const rc = /^rc\.(\d+)$/u.exec(prerelease);
  return rc !== null && Number(rc[1]) >= 6;
}

/**
 * The Cloudflare World declares the capability in its manifest. The Postgres
 * World needs 5.1.1 or later, as Eve's own error says: 5.1.0 admits
 * `start({ hook })`, but Eve passes `experimental_hook`. An unreadable
 * version is left to Eve, the runtime authority.
 */
function worldAdmitsAtomicStartHook(
  world: string,
  manifest: { readonly version?: string; readonly eden?: { readonly capabilities?: { readonly atomicStartHook?: boolean } } },
): boolean {
  if (world === "@moinulmoin/eden-world-cloudflare") {
    return manifest.eden?.capabilities?.atomicStartHook === true;
  }
  const match = typeof manifest.version === "string"
    ? /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/u.exec(manifest.version)
    : null;
  if (match === null) return true;
  const order = Number(match[1]) - 5 || Number(match[2]) - 1 || Number(match[3]) - 1;
  return order > 0 || (order === 0 && match[4] === undefined);
}

/**
 * Fails deploy/preflight when a known durable World would trip Eve's runtime
 * World-compatibility rejection. Unreadable manifests
 * mirror Eve's own behavior (skip); Eve is the runtime authority.
 */
export async function checkEveWorldPairing(
  candidate: EveProjectBuildCandidate,
  world: string | undefined,
): Promise<EvePreflightCheck | undefined> {
  if (world !== "@workflow/world-postgres" &&
      world !== "@moinulmoin/eden-world-cloudflare") return undefined;
  const eveManifest = await readInstalledManifest(
    candidate.snapshotRoot,
    "eve",
  );
  const worldManifest = await readInstalledManifest(
    candidate.snapshotRoot,
    world,
  );
  if (
    world === "@moinulmoin/eden-world-cloudflare" &&
    worldManifest?.eden?.capabilities?.worldRpcAuth !== true
  ) {
    return check(
      "EVE_WORLD_PAIRING",
      "failed",
      "The installed Cloudflare World lets the agent's sandbox read and change every session's workflow state.",
      "Install @moinulmoin/eden-world-cloudflare@0.11.2 or later; see docs/troubleshooting.md.",
    );
  }
  if (
    worldManifest !== undefined &&
    eveRequiresAtomicStartHook(eveManifest?.version) &&
    !worldAdmitsAtomicStartHook(world, worldManifest)
  ) {
    const minimum = world === "@workflow/world-postgres" ? "5.1.1" : "0.11.2";
    return check(
      "EVE_WORLD_PAIRING",
      "failed",
      `Eve ${eveManifest?.version} needs a World with atomic start hooks, and the installed ${world} ${worldManifest.version ?? "(unknown version)"} does not have them; every new session would fail with HTTP 500.`,
      `Install ${world}@${minimum} or later; see docs/troubleshooting.md.`,
    );
  }
  const expectedRange = eveManifest === undefined
    ? undefined
    : [
      eveManifest.devDependencies,
      eveManifest.dependencies,
      eveManifest.peerDependencies,
    ]
      .map((deps) => deps?.["@workflow/core"])
      .find((value): value is string =>
        typeof value === "string" && value.trim().length > 0
      );
  if (expectedRange === undefined) return undefined;
  const declared = worldManifest === undefined
    ? undefined
    : ["@workflow/core", "@workflow/world"]
      .map(
        (name) => ({
          packageName: name,
          range: worldManifest.dependencies?.[name] ??
            worldManifest.peerDependencies?.[name],
        }),
      )
      .find(
        (entry): entry is { packageName: string; range: string } =>
          typeof entry.range === "string" && entry.range.trim().length > 0,
      );
  if (declared === undefined) return undefined;
  const declaredLine = parseWorkflowVersionLine(declared.range);
  const expectedLine = parseWorkflowVersionLine(expectedRange);
  if (declaredLine === undefined || expectedLine === undefined) {
    return undefined;
  }
  const mismatch = declaredLine.major !== expectedLine.major ||
    (declaredLine.prereleaseTag !== undefined &&
      expectedLine.prereleaseTag !== undefined &&
      declaredLine.prereleaseTag !== expectedLine.prereleaseTag);
  if (mismatch) {
    return check(
      "EVE_WORLD_PAIRING",
      "failed",
      `The installed ${world} targets ${declared.packageName} ${declared.range}, but the project's Eve bundles @workflow/core ${expectedRange}; Eve rejects this World at runtime.`,
      `Install the ${world} release whose ${declared.packageName} dependency matches the Eve-bundled @workflow/core ${expectedRange} line; see docs/deploy.md.`,
    );
  }
  return check(
    "EVE_WORLD_PAIRING",
    "passed",
    `The installed ${world} ${declared.packageName} dependency ${declared.range} pairs with the Eve-bundled @workflow/core ${expectedRange}.`,
  );
}

/**
 * Returns a generic reason when the URL targets a transaction-mode pooler.
 * Never returns URL content; only a safe classification of the host/port.
 */
function pooledPostgresReason(
  connectionString: string | undefined,
): string | undefined {
  if (connectionString === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return undefined;
  }
  if (url.hostname.includes("-pooler")) {
    return "a transaction-mode pooler host";
  }
  if (url.port === "6543") {
    return "a transaction-mode pooler port";
  }
  return undefined;
}

async function collectEveRuntimeInputWarnings(
  runtimeConfig: EveRuntimeConfig | undefined,
): Promise<EvePreflightWarning[]> {
  const warnings: EvePreflightWarning[] = [];
  if (runtimeConfig !== undefined) {
    const pooledReason = runtimeConfig.withProtectedValues((values) =>
      pooledPostgresReason(
        values.WORKFLOW_POSTGRES_URL ?? values.DATABASE_URL,
      )
    );
    if (pooledReason !== undefined) {
      warnings.push({
        id: "EVE_WORLD_POSTGRES_POOLED",
        message:
          `The configured Postgres connection uses ${pooledReason}; transaction-mode poolers accept LISTEN but never deliver notifications, so live session streaming hangs.`,
        remediation:
          "Use the direct, unpooled Postgres URL for WORKFLOW_POSTGRES_URL (on Neon, the unpooled host without -pooler); see docs/deploy.md#durable-state-postgres-world.",
      });
    }
  }
  return warnings;
}

export function runtimeConfigExclusion(
  config: EveRuntimeConfig | undefined,
): EveRuntimeConfigExclusion | undefined {
  if (config === undefined) return undefined;
  return {
    envFilePath: config.inputPath,
    envFileIdentity: config.inputFileIdentity,
    inputIdentity: config.seam.inputIdentity,
    readInputIdentity: () => config.readInputIdentity(),
    variableNames: config.seam.variableNames,
    redactionRegistered: true,
  };
}

export function candidateMetadata(
  candidate: EveProjectBuildCandidate,
  imageDigest: string | undefined,
): EvePreflightCandidate {
  return {
    generationId: candidate.generationId,
    sourceDigest: candidate.sourceDigest,
    outputDigest: candidate.generatedOutput.outputDigest,
    ...(imageDigest === undefined ? {} : { imageDigest }),
  };
}

async function defaultRuntimeRunner(
  request: EvePreflightRuntimeRunnerRequest,
): Promise<EvePreflightRuntimeEvidence> {
  let result: Awaited<ReturnType<typeof buildEveRuntimeImage>>;
  try {
    const imageRequest: EveRuntimeImageRequest = {
      candidate: request.candidate,
      nodeImage: request.nodeImage,
      hostRequirements: request.hostRequirements,
      ...(request.publicOrigin === undefined
        ? {}
        : { publicOrigin: request.publicOrigin }),
      ...(request.runtimeInjection === undefined
        ? {}
        : { runtimeInjection: request.runtimeInjection }),
      ...(request.workflowWorld === undefined
        ? {}
        : { workflowWorld: request.workflowWorld }),
      retainImage: request.retainImage ?? false,
    };
    result = await buildEveRuntimeImage(imageRequest);
  } catch {
    return {
      ok: false,
      checks: [
        check(
          "VAL-BUILD-005",
          "failed",
          "The Linux/amd64 Eve runtime image runner failed before returning a verified result.",
          "Retry with the pinned Docker/OrbStack runtime and inspect only the owned candidate identities.",
        ),
      ],
      cleanup: {
        bootContainerId: null,
        bootContainerRemoved: false,
        imageIdentity: "indeterminate",
        imageRetained: false,
        verified: false,
      },
    };
  }
  return {
    ok: result.deployable,
    checks: result.checks.map((value) =>
      check(
        value.id,
        value.status === "pass" ? "passed" : "failed",
        value.reason,
        value.remediation ?? undefined,
      )
    ),
    ...(result.image?.imageDigest === undefined
      ? {}
      : { imageDigest: result.image.imageDigest }),
    ...(result.image?.imageReference === undefined
      ? {}
      : { imageReference: result.image.imageReference }),
    cleanup: result.cleanup,
  };
}

export async function checkEveCandidateInputs(
  request: EveCliExecutionRequest,
  options: EvePreflightOptions,
  sandboxPolicy?: EveSandboxBuildPolicy,
) {
  let runtimeConfig: EveRuntimeConfig | undefined;
  let envFileRead = true;
  const warnings: EvePreflightWarning[] = [];
  const checks: EvePreflightCheck[] = [];
  if (request.envFile !== undefined) {
    eveProgress(options, "validating environment file");
  }
  try {
    if (request.envFile === undefined) {
      checks.push(
        check(
          "VAL-SEC-001",
          "skipped",
          "No explicit --env-file was supplied; no implicit project environment source was read.",
        ),
        check(
          "VAL-SEC-002",
          "skipped",
          "No explicit runtime names were supplied; reserved host-name validation was not needed.",
        ),
      );
    } else if (options.runtimeConfigLoader === undefined) {
      checks.push(
        check(
          "VAL-SEC-001",
          "blocked",
          "The explicit environment path was received, but no deployment-safety runtime-config loader was configured.",
          "Pass the opaque --env-file path to the deployment-safety runtime-config seam; the control plane never parses its contents.",
        ),
      );
    } else {
      runtimeConfig = await options.runtimeConfigLoader(
        request.envFile,
        request.cwd,
      );
      checks.push(
        check(
          "VAL-SEC-001",
          "passed",
          "The explicit environment file passed the deployment-safety opaque UTF-8 KEY=VALUE grammar.",
        ),
        check(
          "VAL-SEC-002",
          "passed",
          "The explicit environment file contains no reserved Eve host-variable collision.",
        ),
      );
      warnings.push(
        ...(await collectEveRuntimeInputWarnings(runtimeConfig)),
      );
    }
  } catch (error: unknown) {
    envFileRead = false;
    checks.push(
      error instanceof EveRuntimeConfigError
        ? check(
          "VAL-SEC-001",
          "failed",
          `${error.code}: ${error.message}`,
          error.remediation,
        )
        : check(
          "VAL-SEC-001",
          "failed",
          "The explicit environment file could not be validated safely.",
          "Fix the explicit environment file through the documented opaque grammar, then retry.",
        ),
      blockedAfterFailure(
        "VAL-SEC-002",
        "Reserved-name validation was blocked because explicit environment validation failed.",
      ),
    );
  }

  // Everything Eden can know without building is reported in this one run.
  const sandboxProvider = await checkEveSandboxProvider(request.projectRoot, sandboxPolicy);
  for (const failure of [await checkEveVersion(request.projectRoot), sandboxProvider]) {
    if (failure !== undefined) {
      checks.push(check(
        failure.code,
        "failed",
        failure.message,
        failure.remediation,
      ));
    }
  }
  return { runtimeConfig, checks, warnings, envFileRead, sandboxRefused: sandboxProvider !== undefined };
}

export async function buildEveCandidate(
  request: EveCliExecutionRequest,
  options: EvePreflightOptions,
  generationsRoot: string,
  runtimeConfig: EveRuntimeConfig | undefined,
  checks: EvePreflightCheck[],
  sandboxPolicy?: EveSandboxBuildPolicy,
) {
  eveProgress(
    options,
    "packaging project — snapshot, frozen install, eve build",
  );

  const nodeImage = options.nodeImage ?? DEFAULT_EVE_NODE_IMAGE;
  const artifactRoot = join(
    generationsRoot,
    options.generationId ?? `preflight-${randomUUID()}`,
  );
  let packaging: EveProjectPackagingResult;
  const builder = options.builder ??
    createDockerEveProjectBuilder({ nodeImage });
  try {
    // One plain directory name that can also be part of an image repository
    // name: anything else would put the record where destroy does not look.
    if (options.generationId !== undefined && !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u.test(options.generationId)) {
      throw new Error("The generation id must be a single plain directory name.");
    }
    const baseSnapshotOptions = {
      projectRoot: request.projectRoot,
      artifactRoot,
      builder,
      nodeImage,
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
    } satisfies Parameters<typeof buildEveProjectSnapshot>[0];
    const runtimeExclusion = runtimeConfigExclusion(runtimeConfig);
    packaging = runtimeExclusion === undefined
      ? await buildEveProjectSnapshot(baseSnapshotOptions)
      : await buildEveProjectSnapshot({
        ...baseSnapshotOptions,
        runtimeConfig: runtimeExclusion,
      });
  } catch {
    packaging = {
      schemaVersion: 1,
      worker: "eve-packaging-worker",
      operation: "local-package",
      status: "blocked",
      returnCode: "ROOT_INVALID",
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
      checks: [],
      candidateImageId: null,
      candidateImageRetainedLocally: false,
      writtenPaths: [],
      error: null,
    };
  }
  checks.push(...packaging.checks.map(mapPackagingCheck));
  const discardPackagingImage = async (): Promise<void> => {
    if (
      packaging.candidateImageId === null ||
      builder.discard === undefined
    ) {
      return;
    }
    const result = {
      imageId: packaging.candidateImageId,
      ...(packaging.image?.imageReference === null ||
        packaging.image?.imageReference === undefined
        ? {}
        : { imageReference: packaging.image.imageReference }),
      ...(packaging.image?.imageDigest === null ||
        packaging.image?.imageDigest === undefined
        ? {}
        : { imageDigest: packaging.image.imageDigest }),
      imagePlatform: "linux/amd64" as const,
    };
    try {
      await builder.discard(result);
    } catch {
      checks.push(
        check(
          "VAL-CROSS-004",
          "failed",
          "The intermediate local Eve image could not be removed with exact identity proof.",
          "Inspect only the recorded candidate image identity; do not run broad Docker cleanup.",
        ),
      );
    }
  };
  return { packaging, discardPackagingImage, nodeImage };
}

export async function verifyEveCandidateRuntime(
  request: EveCliExecutionRequest,
  options: EvePreflightOptions,
  input: {
    readonly candidate: EveProjectBuildCandidate;
    readonly nodeImage: EveNodeImage;
    readonly runtimeConfig: EveRuntimeConfig | undefined;
    readonly workflowWorld: string | undefined;
    readonly publicOrigin: string | undefined;
  },
  checks: EvePreflightCheck[],
): Promise<EvePreflightRuntimeEvidence | undefined> {
  const { candidate, nodeImage, runtimeConfig, workflowWorld, publicOrigin } = input;
  let hostRequirements: EveHostRequirements | undefined;
  let hostRequirementsValid = false;
  try {
    if (options.hostRequirements !== undefined) {
      hostRequirements = typeof options.hostRequirements === "function"
        ? await options.hostRequirements(candidate)
        : options.hostRequirements;
    }
  } catch {
    checks.push(
      check(
        "VAL-BUILD-007",
        "failed",
        "The Eve host-capability adapter failed without a verified result.",
        "Return an explicit provider-neutral Linux/amd64, World, sandbox, process, network, and disposable-storage result.",
      ),
    );
  }
  if (hostRequirements === undefined) {
    checks.push(
      check(
        "VAL-BUILD-007",
        "blocked",
        "Eve host capabilities were not proven for this preflight invocation.",
        "Provide an explicit host-capability result; unknown World, sandbox, architecture, device, kernel, network, or durable-storage requirements fail closed.",
      ),
    );
  } else {
    try {
      validateEveHostRequirements(hostRequirements);
      hostRequirementsValid = true;
    } catch (error: unknown) {
      checks.push(
        check(
          "VAL-BUILD-007",
          "failed",
          error instanceof Error
            ? error.message
            : "The Eve host-capability result was not supported by the hosting contract.",
          "Use only the documented Linux/amd64, disposable-process, outbound-network, sandbox, World, and non-durable-storage capabilities.",
        ),
      );
      hostRequirements = undefined;
    }
  }

  let runtimeEvidence: EvePreflightRuntimeEvidence | undefined;
  let runtimeInjection: EveRuntimeInjection | undefined;
  if (hostRequirements !== undefined && hostRequirementsValid) {
    eveProgress(
      options,
      "building linux/amd64 runtime image, booting eve, checking health",
    );
    try {
      if (runtimeConfig !== undefined) {
        runtimeInjection = await prepareEveRuntimeInjection(runtimeConfig, {
          mode: "preflight",
        });
      }
      const runtimeRunner = options.runtimeRunner ?? defaultRuntimeRunner;
      runtimeEvidence = await runtimeRunner({
        candidate,
        nodeImage,
        hostRequirements,
        ...(publicOrigin === undefined ? {} : { publicOrigin }),
        retainImage: request.command === "deploy",
        ...(runtimeInjection === undefined ? {} : { runtimeInjection }),
        ...(workflowWorld === undefined ? {} : { workflowWorld }),
      });
      checks.push(...runtimeEvidence.checks);
      const requiredRuntimeChecks = [
        "VAL-BUILD-005",
        "VAL-BUILD-006",
        "VAL-BUILD-007",
      ] as const;
      const runtimeProofComplete = requiredRuntimeChecks.every((id) =>
        runtimeEvidence?.checks.some((value) =>
          value.id === id && value.status === "passed"
        )
      );
      const runtimeImageIdentityValid =
        IMAGE_ID_PATTERN.test(runtimeEvidence.imageDigest ?? "");
      if (!runtimeProofComplete) {
        checks.push(
          check(
            "VAL-BUILD-005",
            "failed",
            "The runtime seam did not return complete proof of Linux/amd64 image construction, official Eve-start boot, and real health.",
            "Return passed VAL-BUILD-005, VAL-BUILD-006, and VAL-BUILD-007 checks from the disposable runtime runner.",
          ),
        );
      }
      if (!runtimeImageIdentityValid) {
        checks.push(
          check(
            "VAL-BUILD-005",
            "failed",
            "The runtime seam did not return an exact immutable Linux/amd64 image digest.",
            "Return the verified sha256 image identity from the disposable runtime runner.",
          ),
        );
      }
      if (!runtimeEvidence.ok && runtimeProofComplete) {
        checks.push(
          check(
            "VAL-BUILD-005",
            "failed",
            "The local Eve runtime runner did not prove a deployable Linux/amd64 candidate.",
            "Inspect the project-local Eve start supervisor, sandbox prewarm, Workflow World startup, and real health route.",
          ),
        );
      }
      if (
        !runtimeEvidence.cleanup.bootContainerRemoved ||
        (
          request.command === "preflight" &&
          runtimeEvidence.cleanup.imageRetained
        ) ||
        runtimeEvidence.cleanup.imageIdentity !== "exact" ||
        !runtimeEvidence.cleanup.verified
      ) {
        checks.push(
          check(
            "VAL-CROSS-004",
            "failed",
            "The disposable Eve runtime did not return verified exact cleanup evidence.",
            "Remove and verify only the task-owned runtime image and boot container before retrying; never use broad Docker cleanup.",
          ),
        );
      }
      await revalidateEveRuntimeCandidate(candidate);
      await revalidateEveProjectCandidateInputs(
        candidate,
        runtimeConfigExclusion(runtimeConfig),
      );
    } catch (error: unknown) {
      checks.push(
        check(
          error instanceof EveRuntimeConfigError
            ? "VAL-SEC-003"
            : error instanceof EvePackagingError && error.code === "SOURCE_RACE"
              ? "VAL-CROSS-004"
              : "VAL-BUILD-005",
          "failed",
          error instanceof Error
            ? error.message
            : "The local Linux/amd64 Eve runtime candidate failed without a safe diagnostic.",
          "Inspect the owned candidate and retry after fixing the project-local Eve start, sandbox, World, and health path.",
        ),
      );
    }
  } else {
    checks.push(
      blockedAfterFailure(
        "VAL-BUILD-005",
        "Image, Eve-start, and real health checks were blocked because host capability was not proven.",
      ),
    );
  }

  return runtimeEvidence;
}

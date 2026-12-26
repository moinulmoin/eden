import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import {
  EveCliError,
  EVE_NAME_PATTERN,
  type EveCliEnvironment,
  type EveCliExecutionRequest,
} from "./eve.js";
import type { EveCredentialCaptureFile, EveNodeImage, EveProjectBuildCandidate, EveProjectBuilder } from "./eve-packaging.js";
import type { EveHostRequirements, EveRuntimeCleanup, EveRuntimeImageDiscardRequest } from "./eve-runtime-image.js";
import {
  EveRuntimeConfigError,
  redactEveRuntimeOutput,
  type EveRuntimeConfig,
  type EveRuntimeInjection,
  type EveRuntimeProtectedStore,
} from "./eve-runtime-config.js";
import type { CloudflareCliRunner } from "./eve-cloudflare-cli.js";
import {
  buildEveCandidate,
  candidateMetadata,
  checkEveCandidateInputs,
  checkEveWorldPairing,
  EveCompiledAgentError,
  readCompiledAgent,
  untestedEveVersionWarning,
  verifyEveCandidateRuntime,
} from "./eve-candidate.js";
import { allChecksClear, blockedAfterFailure, check, emitLine, humanOutput, safeText } from "./eve-checks.js";
import {
  boundedResourceName,
  cloudflareBlockedInspection,
  cloudflareProvider,
  cloudflareTargetLayout,
  DESTROY_RECORD_OUTSIDE_PROJECT,
  type CloudflareCheckedTarget,
  type EveDeploymentMetadata,
  type EveCloudflareReadRunner,
  type EveDeploymentRpcRunner,
  type EveDeploymentPublicationRunner,
  type EveDeploymentCompensationRunner,
  type EveDeploymentHealthRunner,
  type EveImagePublicationRunner,
  type EveDestroyCloudflareReadRunner,
  type EveWorkerDeleteRunner,
  type EveContainerDeleteRunner,
  type EveRegistryObjectKept,
  type EveRegistryRepositoryDeleteRunner,
} from "./eve-cloudflare-provider.js";
import {
  acquireEveTargetLock,
  eveGenerationStateWriter,
  eveTargetFoldersLocal,
  eveTargetStateWriter,
  releaseEveTargetLock,
  removeBuildCopies,
  type EveTargetLock,
  type EveTargetStateLayout,
} from "./eve-target-state.js";

export { DEFAULT_EVE_HOST_REQUIREMENTS, DEFAULT_EVE_NODE_IMAGE } from "./eve-candidate.js";
export { exactTargetContainerEntries } from "./eve-cloudflare-provider.js";
export type {
  EveDeploymentStatus,
  EveDeploymentMetadata,
  EveCloudflareTargetState,
  EveCloudflareReadRequest,
  EveCloudflareReadResult,
  EveCloudflareReadRunner,
  EveDeploymentIdentity,
  EveDeploymentIdentityProof,
  EveAffinityDeployment,
  EveDeploymentDrainState,
  EveDeploymentRpcRunner,
  EveDeploymentPublicationRequest,
  EveDeploymentPublicationResult,
  EveDeploymentPublicationRunner,
  EveDeploymentCompensationRequest,
  EveDeploymentCompensationRunner,
  EveDeploymentHealthRequest,
  EveDeploymentHealthResult,
  EveDeploymentHealthRunner,
  EveImagePublicationRequest,
  EveImagePublicationResult,
  EveImagePublicationRunner,
  EveDestroyTargetRead,
  EveDestroyCloudflareReadRunner,
  EveWorkerDeleteRunner,
  EveContainerDeleteRunner,
  EveRegistryObjectKept,
  EveRegistryRepositoryDeleteOutcome,
  EveRegistryRepositoryDeleteRunner,
  EveDestroyCloudflareReadRequest,
} from "./eve-cloudflare-provider.js";

export type EvePreflightCheckStatus =
  | "passed"
  | "failed"
  | "blocked"
  | "skipped";

export interface EvePreflightCheck {
  readonly id: string;
  readonly status: EvePreflightCheckStatus;
  readonly message: string;
  readonly remediation?: string;
}

export interface EvePreflightCandidate {
  readonly generationId: string;
  readonly sourceDigest: string;
  readonly outputDigest: string;
  readonly imageDigest?: string;
}

export interface EvePreflightWarning {
  readonly id: string;
  readonly message: string;
  readonly remediation?: string;
}

interface EveOutcomeError {
  readonly code: string;
  readonly message: string;
  readonly remediation: string;
  readonly source: string;
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly source?: string }[];
}

function eveOutcomeError(error: unknown, source: string): EveOutcomeError {
  const failure = error instanceof EveCliError ? error : new EveCliError({
    code: error instanceof EveRuntimeConfigError ? error.code : "EVE_EXECUTION_FAILED",
    message: error instanceof Error ? error.message : "The Eve operation failed.",
    source: error instanceof EveRuntimeConfigError ? error.source ?? source : source,
    ...(error instanceof EveRuntimeConfigError
      ? { remediation: error.remediation }
      : {}),
  });
  return {
    code: failure.code,
    message: safeText(failure.message),
    remediation: failure.remediation,
    source: failure.source ?? source,
    diagnostics: failure.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      message: safeText(diagnostic.message),
    })),
  };
}

export interface EvePreflightResult {
  readonly command: "eden preflight" | "eden deploy";
  readonly ok: boolean;
  readonly environment: EveCliEnvironment;
  readonly name: string;
  readonly checks: readonly EvePreflightCheck[];
  readonly warnings: readonly EvePreflightWarning[];
  /** On deploy, with `EVE_REGISTRY_OBJECTS_KEPT`: what Cloudflare's registry still lists after Eden's delete. */
  readonly registryObjectsKept?: readonly EveRegistryObjectKept[];
  readonly candidate: EvePreflightCandidate | null;
  readonly deployment?: EveDeploymentMetadata | (
    Partial<EveDeploymentMetadata> & {
      readonly status: "indeterminate";
      readonly reason: string;
      readonly evidenceRetained: true;
      readonly evidenceLocation: string;
    }
  );
  readonly error?: EveOutcomeError;
}

export interface EvePreflightRuntimeEvidence {
  readonly ok: boolean;
  readonly checks: readonly EvePreflightCheck[];
  readonly imageDigest?: string;
  readonly imageReference?: string;
  readonly cleanup: EveRuntimeCleanup;
}

export interface EvePreflightRuntimeRunnerRequest {
  readonly candidate: EveProjectBuildCandidate;
  readonly nodeImage: EveNodeImage;
  readonly hostRequirements: EveHostRequirements;
  readonly publicOrigin?: string;
  readonly runtimeInjection?: EveRuntimeInjection;
  readonly retainImage?: boolean;
  readonly workflowWorld?: string;
}

export type EvePreflightRuntimeRunner = (
  request: EvePreflightRuntimeRunnerRequest,
) => EvePreflightRuntimeEvidence | Promise<EvePreflightRuntimeEvidence>;

export type EveRuntimeImageDiscardRunner = (
  request: EveRuntimeImageDiscardRequest,
) => boolean | Promise<boolean>;

export interface EvePreflightOptions {
  /**
   * The candidate builder is intentionally the existing packaging seam. It
   * owns source snapshots, frozen installs, project-local Eve build, and
   * source/input race checks.
   */
  readonly builder?: EveProjectBuilder;
  readonly nodeImage?: EveNodeImage;
  /** Set by the Docker target, the only one where a project may select Eve's DockerSandbox. */
  readonly allowDockerSandbox?: boolean;
  /**
   * The name of the generation directory to create under
   * .eden/eve-deploy/generations, the only place deploy and destroy keep
   * records. A random one when omitted.
   */
  readonly generationId?: string;
  /**
   * Files the AWS SDK reads for credentials in this run, resolved by the AWS
   * provider once per command. Capture refuses a project file with the same
   * device and inode or the same canonical path. Other targets pass none.
   */
  readonly credentialFiles?: readonly EveCredentialCaptureFile[];
  readonly hostRequirements?:
    | EveHostRequirements
    | ((
      candidate: EveProjectBuildCandidate,
    ) => EveHostRequirements | Promise<EveHostRequirements>);
  /**
   * The default runtime runner passes env-file values only through the
   * deployment-safety protected local injection seam; callers may supply one.
   */
  readonly runtimeRunner?: EvePreflightRuntimeRunner;
  /**
   * Deployment-safety owns opening/parsing the opaque environment file. The
   * control plane receives only this typed handoff.
   */
  readonly runtimeConfigLoader?: EveRuntimeConfigLoader;
  readonly cloudflareRead?: EveCloudflareReadRunner;
  /** Runs one cf command. The default runs the cf Eden installs, in a private folder. */
  readonly cloudflareCli?: CloudflareCliRunner;
  readonly containerImageReference?: string;
  readonly protectedStore?: EveRuntimeProtectedStore;
  readonly publish?: EveDeploymentPublicationRunner;
  readonly publishImage?: EveImagePublicationRunner;
  readonly deploymentRpc?: EveDeploymentRpcRunner;
  readonly compensate?: EveDeploymentCompensationRunner;
  readonly health?: EveDeploymentHealthRunner;
  readonly afterPromotion?: () => void | Promise<void>;
  readonly discardRuntimeImage?: EveRuntimeImageDiscardRunner;
  readonly retainRuntimeImage?: boolean;
  readonly stdout?: (line: string) => void;
  /**
   * "human" prints short progress lines and a summary; "json" prints only the
   * machine-readable result object. Programmatic callers default to "json";
   * the CLI passes "human" unless --json was supplied.
   */
  readonly outputFormat?: "human" | "json";
  /**
   * Destroy seams. Defaults use the immutable local deployment record,
   * cf, and direct registry requests; tests may inject exact fakes.
   */
  readonly destroyCloudflareRead?: EveDestroyCloudflareReadRunner;
  readonly deleteWorker?: EveWorkerDeleteRunner;
  readonly deleteContainer?: EveContainerDeleteRunner;
  readonly deleteRegistryRepository?: EveRegistryRepositoryDeleteRunner;
  /**
   * Called with the Eve version and World package the command resolved, for
   * the anonymous usage event; telemetry reads no project file itself.
   */
  readonly onResolved?: (resolved: { readonly eveVersion?: string; readonly world?: string }) => void;
}

export type EveRuntimeConfigLoader = (
  path: string,
  cwd: string,
) => EveRuntimeConfig | Promise<EveRuntimeConfig>;

interface EvePreflightCollection {
  readonly result: EvePreflightResult;
  readonly runtimeConfig: EveRuntimeConfig | undefined;
  readonly candidate?: EveProjectBuildCandidate;
  readonly projectId?: string;
  readonly runtimeEvidence?: EvePreflightRuntimeEvidence;
  readonly target?: CloudflareCheckedTarget;
  readonly workflowWorld?: string | undefined;
}

function eveCheckLines(
  checks: readonly EvePreflightCheck[],
): readonly string[] {
  const lines: string[] = [];
  for (const value of checks) {
    const glyph = value.status === "passed"
      ? "✓"
      : value.status === "skipped"
        ? "-"
        : "✗";
    lines.push(`${glyph} ${value.id} — ${value.message}`);
    if (
      (value.status === "failed" || value.status === "blocked") &&
      value.remediation !== undefined
    ) {
      lines.push(`  → ${value.remediation}`);
    }
  }
  return lines;
}

function formatEveElapsed(startedAt: number): string {
  const elapsed = (Date.now() - startedAt) / 1000;
  return `${elapsed.toFixed(elapsed < 10 ? 1 : 0)}s`;
}



/**
 * Human summary lines for a preflight or deploy result: every check with a
 * status glyph, then a compact tail with the outcome.
 */
function humanEveResultLines(
  result: EvePreflightResult,
  startedAt: number,
  eveVersion: string | undefined,
): readonly string[] {
  const lines: string[] = [...eveCheckLines(result.checks)];
  for (const warning of result.warnings) {
    lines.push(`! ${warning.id} — ${safeText(warning.message)}`);
    if (warning.remediation !== undefined) {
      lines.push(`  → ${safeText(warning.remediation)}`);
    }
  }
  for (const object of result.registryObjectsKept ?? []) {
    lines.push(`  kept: ${safeText(object.ref)} (${object.class})`);
  }
  const elapsed = formatEveElapsed(startedAt);
  const commandLabel = result.command === "eden deploy" ? "deploy" : "preflight";
  if (result.ok) {
    if (result.command === "eden deploy") {
      const url = result.deployment?.stableWorkersDevOrigin;
      lines.push(
        "",
        `✓ ${result.deployment?.operation === "update" ? "updated" : "deployed"} ${result.name} (${result.environment})` +
          (eveVersion === undefined ? "" : ` · eve ${eveVersion}`),
      );
      if (url !== undefined) lines.push(url);
      lines.push(`done in ${elapsed}`);
    } else {
      lines.push(
        "",
        `✓ ${result.name} (${result.environment}) — preflight passed in ${elapsed}`,
      );
    }
    return lines;
  }
  const firstFailure = result.checks.find((value) =>
    value.status === "failed" || value.status === "blocked"
  );
  if (result.deployment !== undefined) {
    lines.push(
      "",
      `✗ ${commandLabel} ${result.deployment.status === "deployed" ? "deployed; cleanup failed" : result.deployment.status}`,
      `  → ${result.deployment.status === "indeterminate"
        ? "The outcome is indeterminate; inspect the retained ownership evidence before retrying the same exact target."
        : result.deployment.status === "deployed"
          ? "The deployment is live; cleanup failed, so do not retry the deployment."
          : "The deployment failed before promotion; the exact target was not claimed."
      }`,
    );
  } else if (firstFailure !== undefined) {
    lines.push(
      "",
      `✗ ${commandLabel} failed — first failing check: ${firstFailure.id}`,
    );
  } else {
    lines.push("", `✗ ${commandLabel} failed`);
  }
  lines.push(`stopped after ${elapsed}`);
  return lines;
}

function emitEveResult(
  options: EvePreflightOptions,
  result: EvePreflightResult,
  startedAt: number,
  eveVersion: string | undefined,
): void {
  if (humanOutput(options)) {
    for (const line of humanEveResultLines(result, startedAt, eveVersion)) {
      emitLine(options, line);
    }
    return;
  }
  (options.stdout ?? (() => undefined))(JSON.stringify(result, (_key, value: unknown) =>
    typeof value === "string" ? redactEveRuntimeOutput(value) : value
  ));
}

/**
 * Human summary lines for a destroy outcome: removed resources, anything
 * retained, and the outcome tail.
 */
function humanEveDestroyLines(
  outcome: EveDestroyOutcome,
  startedAt: number,
): readonly string[] {
  const lines = [...eveCheckLines(outcome.checks)];
  for (const warning of outcome.warnings ?? []) {
    lines.push(`! ${warning.id} — ${safeText(warning.message)}`);
    if (warning.remediation !== undefined) {
      lines.push(`  → ${safeText(warning.remediation)}`);
    }
  }
  for (const object of outcome.registryObjectsKept ?? []) {
    lines.push(`  kept: ${safeText(object.ref)} (${object.class})`);
  }
  const elapsed = formatEveElapsed(startedAt);
  if (outcome.ok) {
    lines.push(
      "",
      outcome.status === "absent"
        ? `✓ ${outcome.name} (${outcome.environment}) is already absent — nothing removed`
        : `✓ destroyed ${outcome.name} (${outcome.environment}) in ${elapsed}`,
      "  retained: local deployment records under .eden/eve-deploy",
    );
    return lines;
  }
  const firstFailure = outcome.checks.find((value) =>
    value.status === "failed" || value.status === "blocked"
  );
  lines.push(
    "",
    `✗ destroy ${outcome.name} ${outcome.status}` +
      (firstFailure === undefined ? "" : ` — first failing check: ${firstFailure.id}`),
  );
  return lines;
}

function emitEveDestroyOutcome(
  options: EvePreflightOptions,
  outcome: EveDestroyOutcome,
  startedAt: number,
): void {
  if (humanOutput(options)) {
    for (const line of humanEveDestroyLines(outcome, startedAt)) {
      emitLine(options, line);
    }
    return;
  }
  (options.stdout ?? (() => undefined))(JSON.stringify({ command: "eden destroy", ...outcome }, (_key, value: unknown) =>
    typeof value === "string" ? redactEveRuntimeOutput(value) : value
  ));
}

async function acquireCloudflareTargetLock(
  layout: EveTargetStateLayout,
  environment: EveCliEnvironment,
  name: string,
): Promise<EveTargetLock> {
  // One lock per name: both environments of a name publish the same Worker.
  return acquireEveTargetLock(
    layout,
    name,
    () => `${JSON.stringify({
      kind: "eden.eve.deploy.lock",
      version: 1,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      environment,
      name,
    })}\n`,
    () => new EveCliError({
      code: "EVE_DEPLOY_BUSY",
      message:
        "Another eden run in this project folder holds the lock for this name, which is one Worker in both environments; retry after it finishes.",
      source: "deployment-lock",
    }),
  );
}

async function collectEvePreflight(
  request: EveCliExecutionRequest,
  options: EvePreflightOptions,
  layout: EveTargetStateLayout,
): Promise<EvePreflightCollection> {
  const { runtimeConfig, checks, warnings: hints, envFileRead, sandboxRefused } =
    await checkEveCandidateInputs(request, options);
  const access = await cloudflareProvider.checkAccess(request, options, {
    runtimeConfig, envFileRead, sandboxRefused,
  });
  hints.push(...access.warnings);
  checks.push(...access.checks);
  let warnings = hints;
  if (!allChecksClear(checks)) {
    return {
      result: {
        command: request.command === "deploy" ? "eden deploy" : "eden preflight",
        ok: false,
        environment: request.environment,
        name: request.name,
        checks,
        warnings,
        candidate: null,
      },
      runtimeConfig,
    };
  }

  const { packaging, discardPackagingImage, nodeImage } = await buildEveCandidate(
    request, options, layout.generationsRoot, runtimeConfig, checks,
  );
  if (!packaging.deployable || packaging.candidate === null) {
    checks.push(
      blockedAfterFailure(
        "VAL-BUILD-005",
        "Linux/amd64 image, official Eve-start boot, and real health checks were blocked because no immutable candidate was produced.",
      ),
      ...cloudflareBlockedInspection("packaging"),
    );
    return {
      result: {
        command: request.command === "deploy" ? "eden deploy" : "eden preflight",
        ok: false,
        environment: request.environment,
        name: request.name,
        checks,
        warnings,
        candidate: null,
      },
      runtimeConfig,
    };
  }

  const candidate = packaging.candidate;
  let compiled;
  try {
    compiled = await readCompiledAgent(candidate);
  } catch (error) {
    if (!(error instanceof EveCompiledAgentError)) throw error;
    await discardPackagingImage();
    checks.push(check(error.code, "failed", error.message, error.remediation));
    return {
      result: {
        command: request.command === "deploy" ? "eden deploy" : "eden preflight",
        ok: false,
        environment: request.environment,
        name: request.name,
        checks,
        warnings,
        candidate: candidateMetadata(candidate, undefined),
      },
      runtimeConfig,
    };
  }
  const workflowWorld = compiled.world;
  const untested = untestedEveVersionWarning(candidate.eveVersion);
  if (untested !== undefined) warnings.push(untested);
  options.onResolved?.({ eveVersion: candidate.eveVersion, world: workflowWorld ?? "local" });
  const inspection = await cloudflareProvider.inspectTarget(request, options, {
    scope: access.scope,
    candidate,
    workflowWorld,
    compiled,
    projectId: packaging.project?.projectId,
    runtimeConfig,
    warnings,
  });
  checks.push(...inspection.checks);
  warnings = inspection.warnings;
  const worldPairing = await checkEveWorldPairing(candidate, workflowWorld);
  if (worldPairing !== undefined) checks.push(worldPairing);
  if (!allChecksClear(checks)) {
    await discardPackagingImage();
    return {
      result: {
        command: request.command === "deploy" ? "eden deploy" : "eden preflight",
        ok: false,
        environment: request.environment,
        name: request.name,
        checks,
        warnings,
        candidate: candidateMetadata(candidate, undefined),
      },
      runtimeConfig,
    };
  }
  let target: CloudflareCheckedTarget | undefined;
  let publicOrigin: string | undefined;
  if (request.command === "deploy") {
    const exact = await inspection.readExact();
    if (exact.target === undefined) {
      await discardPackagingImage();
      checks.push(...exact.failureChecks());
      return {
        result: {
          command: "eden deploy",
          ok: false,
          environment: request.environment,
          name: request.name,
          checks,
          warnings,
          candidate: candidateMetadata(candidate, undefined),
        },
        runtimeConfig,
      };
    }
    checks.push(...exact.checks);
    target = exact.target;
    publicOrigin = exact.publicOrigin;
    if (!allChecksClear(checks)) {
      await discardPackagingImage();
      return {
        result: {
          command: "eden deploy",
          ok: false,
          environment: request.environment,
          name: request.name,
          checks,
          warnings,
          candidate: candidateMetadata(candidate, undefined),
        },
        runtimeConfig,
      };
    }
  }
  const runtimeEvidence = await verifyEveCandidateRuntime(request, options, {
    candidate, nodeImage, runtimeConfig, workflowWorld, publicOrigin,
  }, checks);

  const candidateResult = candidateMetadata(
    candidate,
    runtimeEvidence?.imageDigest,
  );
  if (!allChecksClear(checks)) {
    await discardPackagingImage();
    checks.push(...cloudflareBlockedInspection("runtime"));
    return {
      result: {
        command: request.command === "deploy" ? "eden deploy" : "eden preflight",
        ok: false,
        environment: request.environment,
        name: request.name,
        checks,
        warnings,
        candidate: candidateResult,
      },
      runtimeConfig,
    };
  }

  if (target === undefined) {
    const exact = await inspection.readExact();
    if (exact.target === undefined) {
      await discardPackagingImage();
      checks.push(...exact.failureChecks());
      return {
        result: {
          command: "eden preflight",
          ok: false,
          environment: request.environment,
          name: request.name,
          checks,
          warnings,
          candidate: candidateResult,
        },
        runtimeConfig,
      };
    }
    checks.push(...exact.checks);
    target = exact.target;
  }
  await discardPackagingImage();
  return {
    result: {
      command: request.command === "deploy" ? "eden deploy" : "eden preflight",
      ok: allChecksClear(checks),
      environment: request.environment,
      name: request.name,
      checks,
      warnings,
      candidate: candidateResult,
    },
    runtimeConfig,
    candidate,
    ...(packaging.project?.projectId === undefined
      ? {}
      : { projectId: packaging.project.projectId }),
    ...(runtimeEvidence === undefined ? {} : { runtimeEvidence }),
    target,
    workflowWorld,
  };
}

export async function runEveControlPlane(
  callerRequest: EveCliExecutionRequest,
  callerOptions: EvePreflightOptions = {},
): Promise<void> {
  // The caller's callbacks run while Eden awaits and can change these objects.
  const request = Object.freeze({ ...callerRequest });
  const options = Object.freeze({ ...callerOptions });
  const startedAt = Date.now();
  if (humanOutput(options)) {
    emitLine(
      options,
      `eden ${request.command} — ${request.name} (${request.environment})`,
    );
  }
  let lock: EveTargetLock | undefined;
  let collected: EvePreflightCollection | undefined;
  let preflightRoot: string | undefined;
  let result: EvePreflightResult = {
    command: request.command === "deploy" ? "eden deploy" : "eden preflight",
    ok: false,
    environment: request.environment,
    name: request.name,
    checks: [],
    warnings: [],
    candidate: null,
  };
  let primaryError: unknown;
  let failed = false;
  let lockReleased = true;
  try {
    // A name of 62 or 63 characters has no room for a suffix, so its Container
    // application carries the Worker's own name. When that is also what a
    // shorter name's `<name>-container` is cut to, the two targets would
    // share one application.
    const application = boundedResourceName(request.name, "container");
    const sibling = [2, 3, 4, 5, 6, 7, 8, 9, 10]
      .map((cut) => request.name.slice(0, -cut))
      .find((shorter) => EVE_NAME_PATTERN.test(shorter) && boundedResourceName(shorter, "container") === application);
    if (sibling !== undefined) {
      throw new EveCliError({
        code: "EVE_NAME_CONTAINER_SHARED",
        message:
          `The name ${request.name} would get the Container application ${application}, which is also the Container application of the name ${sibling}; nothing was read or changed on Cloudflare.`,
      });
    }
    const layout = cloudflareTargetLayout(request.projectRoot, request.environment, request.name);
    lock = request.command === "deploy"
      ? await acquireCloudflareTargetLock(
        layout,
        request.environment,
        request.name,
      )
      : undefined;
    const generationId = options.generationId ?? `preflight-${randomUUID()}`;
    if (request.command === "preflight") {
      // A folder that is already there belongs to another run, and packaging refuses it.
      const root = join(layout.generationsRoot, generationId);
      preflightRoot = await lstat(root).then(() => undefined, () => root);
    }
    collected = await collectEvePreflight(request, { ...options, generationId }, layout);
    result = collected.result;
    if (!result.ok) {
      throw new EveCliError({
        code: request.command === "deploy"
          ? "EVE_DEPLOY_CHECKS_FAILED"
          : "EVE_PREFLIGHT_FAILED",
        message:
          request.command === "deploy"
            ? "The inline Eve deploy checks failed; nothing was published for this target."
            : "The Eve preflight checks failed; nothing was published for this target.",
      });
    }
    if (request.command === "deploy") {
      const { candidate, projectId, runtimeEvidence, runtimeConfig, workflowWorld, target } = collected;
      if (
        candidate === undefined ||
        target === undefined ||
        runtimeEvidence === undefined ||
        projectId === undefined
      ) {
        throw new EveCliError({
          code: "EVE_DEPLOY_CHECKS_FAILED",
          message: safeText("The inline Eve deploy checks did not return a complete immutable candidate."),
          source: "eden deploy",
        });
      }
      const applied = await cloudflareProvider.apply(request, options, {
        verified: { candidate, projectId, runtimeEvidence, runtimeConfig, workflowWorld },
        target,
        result,
        state: eveGenerationStateWriter(layout, candidate.generationRoot),
        onPromotion: (promoted) => {
          result = promoted;
        },
      });
      result = applied.result;
      if (applied.failure !== undefined) throw applied.failure;
    }
  } catch (error: unknown) {
    failed = true;
    primaryError = error;
  } finally {
    if (preflightRoot !== undefined) await removeBuildCopies(preflightRoot);
    try {
      collected?.runtimeConfig?.dispose();
    } catch (error: unknown) {
      if (!failed) primaryError = error;
      failed = true;
    }
    try {
      lockReleased = lock === undefined || await releaseEveTargetLock(lock);
    } catch (error: unknown) {
      if (!failed) primaryError = error;
      failed = true;
      lockReleased = false;
    }
  }
  if (!lockReleased) {
    primaryError = new EveCliError({
      code: "EVE_DEPLOY_LOCK_RELEASE_UNPROVEN",
      message:
        "The Eve deployment lock could not be released with exact ownership proof; local residue was retained.",
      source: "deployment-lock",
    });
    failed = true;
  }
  if (result !== undefined) {
    if (failed) {
      const error = eveOutcomeError(primaryError, `eden ${request.command}`);
      result = {
        ...result,
        ok: false,
        error,
        ...(error.code === "DEPLOY_INDETERMINATE" && result.deployment === undefined
          ? { deployment: {
            status: "indeterminate" as const,
            reason: error.message,
            evidenceRetained: true as const,
            evidenceLocation: collected?.candidate?.generationRoot ?? join(request.projectRoot, ".eden"),
          } }
          : {}),
      };
    }
    emitEveResult(options, result, startedAt, collected?.candidate?.eveVersion);
  }
  if (failed) {
    throw primaryError;
  }
}

export interface EveDestroyOutcome {
  readonly ok: boolean;
  readonly status: "destroyed" | "absent" | "failed" | "indeterminate";
  readonly environment: EveCliEnvironment;
  readonly name: string;
  readonly checks: readonly EvePreflightCheck[];
  /** Present with `EVE_REGISTRY_OBJECTS_KEPT` when Cloudflare kept registry objects. */
  readonly warnings?: readonly EvePreflightWarning[];
  /** What Cloudflare's registry still lists after Eden's delete. */
  readonly registryObjectsKept?: readonly EveRegistryObjectKept[];
  readonly error?: EveOutcomeError;
}

export async function runEveDestroy(
  callerRequest: EveCliExecutionRequest,
  callerOptions: EvePreflightOptions = {},
): Promise<void> {
  // The caller's callbacks run while Eden awaits and can change these objects.
  const request = Object.freeze({ ...callerRequest });
  const options = Object.freeze({ ...callerOptions });
  const startedAt = Date.now();
  if (humanOutput(options)) {
    emitLine(
      options,
      `eden destroy — ${request.name} (${request.environment})`,
    );
  }
  const checks: EvePreflightCheck[] = [];
  let result: EveDestroyOutcome | undefined;
  const emit = (outcome: EveDestroyOutcome): void => {
    result = outcome;
  };
  const fail = (code: string, message: string, remediation?: string): never => {
    throw new EveCliError({
      code,
      message,
      source: "eden destroy",
      ...(remediation === undefined ? {} : { remediation }),
    });
  };

  let primaryError: unknown;
  let lockReleased = true;
  try {
    const layout = cloudflareTargetLayout(request.projectRoot, request.environment, request.name);
    // Checked before the lock, which is itself a write under .eden.
    if (!await eveTargetFoldersLocal(layout)) {
      fail("EVE_DESTROY_RECORD_UNPROVEN", DESTROY_RECORD_OUTSIDE_PROJECT);
    }
    const lock = await acquireCloudflareTargetLock(
      layout,
      request.environment,
      request.name,
    );
    lockReleased = false;
    try {
      await cloudflareProvider.destroy({
        projectRoot: request.projectRoot,
        environment: request.environment,
        name: request.name,
      }, options, checks, eveTargetStateWriter(layout), emit, fail);
    } finally {
      lockReleased = await releaseEveTargetLock(lock);
    }
  } catch (error: unknown) {
    primaryError = error instanceof EveCliError || error instanceof EveRuntimeConfigError
      ? error
      : new EveCliError({
        code: "EVE_DESTROY_FAILED",
        message: "The eden destroy operation failed.",
        source: "eden destroy",
      });
  }
  if (!lockReleased) {
    primaryError = new EveCliError({
      code: "EVE_DEPLOY_LOCK_RELEASE_UNPROVEN",
      message: "The Eve destroy lock could not be released with exact ownership proof; local residue was retained.",
      source: "deployment-lock",
    });
  }
  if (primaryError !== undefined) {
    const error = eveOutcomeError(primaryError, "eden destroy");
    result = {
      ...(result ?? {
        status: error.code === "EVE_DESTROY_INDETERMINATE" ? "indeterminate" as const : "failed" as const,
        environment: request.environment,
        name: request.name,
        checks,
      }),
      ok: false,
      error,
    };
  }
  if (result !== undefined) emitEveDestroyOutcome(options, result, startedAt);
  if (primaryError !== undefined) throw primaryError;
}

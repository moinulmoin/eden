import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import {
  buildEveCandidate, candidateMetadata, checkEveCandidateInputs, DEFAULT_EVE_HOST_REQUIREMENTS,
  DEFAULT_EVE_NODE_IMAGE, readCompiledWorldSpecifier, readInstalledManifest, runtimeConfigExclusion,
} from "./eve-candidate.js";
import { allChecksClear, check } from "./eve-checks.js";
import type { EvePreflightCandidate, EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import { dockerRequest, writeEveDockerResult } from "./eve-docker-command.js";
import {
  DOCKER_IMAGE_ID, directPostgresUrl, dockerDatabaseFingerprint, dockerFailure, dockerRuntimeNames, selectDockerEngine,
} from "./eve-docker-engine.js";
import { allocateEveDockerLoopbackPort, verifyEveDockerPostgres, withEveDockerPostgresProbe } from "./eve-docker-postgres.js";
import { dockerRunFailure, type DockerCandidateResult, type DockerDestroyResult } from "./eve-docker-provider.js";
import { proveDockerDatabaseAvailable } from "./eve-docker-resources.js";
import type { EveSandboxBuildPolicy } from "./eve-docker-sandbox-build.js";
import { createSandboxJournal, sandboxGenerationWriter } from "./eve-docker-sandbox-journal.js";
import { applySandboxTarget, checkSandboxCapacity, checkSandboxPreparations, destroySandboxTarget, inspectSandboxTarget } from "./eve-docker-sandbox-provider.js";
import { readSandboxHistory, sandboxSwitch } from "./eve-docker-sandbox-state.js";
import { sandboxExec } from "./eve-docker-sandbox-exec.js";
import { dockerLayout, dockerProjectId, nonce, verifyDockerLayout } from "./eve-docker-state.js";
import { createDockerEveProjectBuilder, revalidateEveProjectCandidateInputs } from "./eve-packaging.js";
import { prepareEveRuntimeInjection, readEveRuntimeConfig, type EveRuntimeConfig } from "./eve-runtime-config.js";
import { buildEveRuntimeImage, discardEveRuntimeImage, revalidateEveRuntimeCandidate } from "./eve-runtime-image.js";
import { acquireEveTargetLock, EveTargetPointerReadError, releaseEveTargetLock, type EveTargetLock } from "./eve-target-state.js";
import type { EveCliError, EveCliExecutionRequest, EveCliInvocation } from "./eve.js";

const OPTIONS = { runtimeConfigLoader: (path: string, cwd: string) => readEveRuntimeConfig(path, { cwd }) };

export function sandboxDestroyCommand(request: Pick<EveCliExecutionRequest, "environment" | "name">): string {
  return `node validation/docker-sandbox/transaction-driver.mjs destroy --project . --environment ${request.environment} --name ${request.name}`;
}

const STOPPED_TARGET_FIXES: Readonly<Record<string, string>> = {
  WORLD_MIGRATION_FAILED: "Check that WORKFLOW_POSTGRES_URL is direct, reachable, and has schema migration privileges.",
  EVE_DOCKER_SANDBOX_PROBE: "Restore the exact broker and compiled sandbox image, and inspect the compiled-root canary failure.",
  EVE_DOCKER_SANDBOX_ISOLATION: "Inspect the exact engine, network, mounts and proxy; do not bypass the canary.",
  EVE_DOCKER_SANDBOX_LIMIT: "End unused sessions or reduce sandbox work.",
  EVE_DOCKER_SANDBOX_DISK: "Free storage on the selected Docker engine.",
};

export function stoppedPredecessorFailure(request: Pick<EveCliExecutionRequest, "environment" | "name">, cause: EveCliError): EveCliError {
  const destroy = sandboxDestroyCommand(request);
  const fix = STOPPED_TARGET_FIXES[cause.code] ?? "Preserve the exact evidence and inspect the recorded Docker resources.";
  const remediation = cause.remediation.includes(destroy) ? cause.remediation
    : `${fix} The failed deploy is retained, so a rerun is refused. Run ${destroy} to remove the stopped target before deploying again.`;
  return dockerFailure(cause.code, `${cause.message} The previous release is stopped and the target is not serving.`, remediation);
}

export async function runEveDockerSandboxCommand(
  invocation: EveCliInvocation,
  cwd: string,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  policy: EveSandboxBuildPolicy,
): Promise<{ error: EveCliError | undefined; resolved: { eveVersion?: string; world?: string } }> {
  let request: EveCliExecutionRequest | undefined;
  let lock: EveTargetLock | undefined;
  let runtimeConfig: EveRuntimeConfig | undefined;
  let candidate: EvePreflightCandidate | null = null;
  let result: DockerCandidateResult | DockerDestroyResult | undefined;
  let error: EveCliError | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  let resolved: { eveVersion?: string; world?: string } = {};
  const checks: EvePreflightCheck[] = [];
  const warnings: EvePreflightWarning[] = [];
  try {
    if (policy.target !== "docker" || policy.dockerProviderVersion === undefined || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(policy.dockerProviderVersion)) {
      throw dockerFailure("EVE_DOCKER_SANDBOX_POLICY", "The internal Docker sandbox boundary requires an exact supported provider policy.");
    }
    request = await dockerRequest(invocation, cwd);
    const selected = request;
    const layout = dockerLayout(request);
    await verifyDockerLayout(layout);
    lock = await acquireEveTargetLock(layout, layout.pointerKey,
      () => `${JSON.stringify({ pid: process.pid, command: invocation.command, target: "docker", nonce: nonce() })}\n`,
      () => dockerFailure("EVE_DEPLOY_BUSY", "This project already has a Docker mutation lock; no interrupted transaction is replayed.",
        `Resolve the exact recorded lock and daemon reservation without stealing them, then run ${sandboxDestroyCommand(selected)} from the checkout, with --project set to the selected project.`));
    await verifyDockerLayout(layout);
    const engine = await selectDockerEngine(request.projectRoot);
    const history = await readSandboxHistory(layout, request, engine.id);
    checks.push(check("DOCKER-DAEMON", "passed", "The internal sandbox uses the pinned local Linux Docker engine."));
    if (request.command === "destroy") {
      result = await destroySandboxTarget({ request, engine, history, checks, warnings });
    } else {
      await checkSandboxPreparations({ request, engine, recover: false });
      const inputs = await checkEveCandidateInputs(request, OPTIONS, policy);
      runtimeConfig = inputs.runtimeConfig;
      checks.push(...inputs.checks);
      warnings.push(...inputs.warnings);
      if (!allChecksClear(checks) || runtimeConfig === undefined) throw dockerFailure("EVE_PREFLIGHT_FAILED", "The internal Docker sandbox input checks did not pass.");
      const config = runtimeConfig;
      dockerRuntimeNames(config.seam.variableNames);
      if (config.seam.variableNames.some((name) => /^EDEN_SANDBOX_/u.test(name) || name === "EVE_DEV")) {
        throw dockerFailure("EVE_ENV_RESERVED_VARIABLE", "The explicit env file contains a variable reserved for the internal Docker sandbox.",
          "Remove EDEN_SANDBOX_* and EVE_DEV variables from the explicit env file, then rerun the internal preflight.");
      }
      const postgresUrl = config.withProtectedValues((values) => directPostgresUrl(values.WORKFLOW_POSTGRES_URL));
      const databaseFingerprint = dockerDatabaseFingerprint(postgresUrl);
      if (history.current !== undefined && (history.current.intent.databaseFingerprint !== databaseFingerprint ||
        history.current.intent.providerVersion !== policy.dockerProviderVersion)) sandboxSwitch();
      await inspectSandboxTarget(engine, history);
      if (request.command === "deploy") await proveDockerDatabaseAvailable(engine, request, dockerProjectId(request.projectRoot), databaseFingerprint);
      const preparationNonce = nonce();
      const generationId = request.command === "deploy" ? `docker-${preparationNonce}` : `preflight-${randomUUID()}`;
      const preparation = await createSandboxJournal(layout, "preparations", preparationNonce, {
        schemaVersion: 2, target: "docker", status: "intent", operation: "prepare", engineId: engine.id,
        projectId: dockerProjectId(request.projectRoot), generationId, nonce: preparationNonce,
      });
      const preparationEvidence = { engineId: engine.id, nonce: preparationNonce, writer: preparation.writer };
      await engine.assertPinned();
      const prepared = await buildEveCandidate(request, {
        generationId, builder: createDockerEveProjectBuilder({ nodeImage: DEFAULT_EVE_NODE_IMAGE,
          scope: { socket: engine.socket, engineId: engine.id, assertPinned: engine.assertPinned, writer: preparation.writer } }),
      }, layout.generationsRoot, config, checks, policy);
      const built = prepared.packaging.candidate;
      await prepared.discardPackagingImage();
      if (built === null || !prepared.packaging.deployable || !allChecksClear(checks)) {
        throw dockerFailure(prepared.packaging.returnCode === "CLEANUP_UNVERIFIED" ? "CLEANUP_UNVERIFIED" : "EVE_BUILD_FAILED",
          "The immutable internal sandbox candidate could not be built.");
      }
      if (built.dockerSandbox === undefined || built.eveVersion !== "1.7.0" ||
        await readCompiledWorldSpecifier(built) !== "@workflow/world-postgres" ||
        (await readInstalledManifest(built.snapshotRoot, "@workflow/world-postgres"))?.version !== "5.5.2") {
        if (built.dockerSandbox === undefined && history.current !== undefined) sandboxSwitch();
        throw dockerFailure("EVE_DOCKER_SANDBOX_POLICY", "The verified build did not select the approved Docker sandbox and Eve/Postgres World pair.");
      }
      if (history.current !== undefined && JSON.stringify(history.current.intent.sandbox) !== JSON.stringify({
        provider: built.dockerSandbox.provider, protocol: built.dockerSandbox.protocol, egress: built.dockerSandbox.egress,
      })) sandboxSwitch();
      resolved = { eveVersion: built.eveVersion, world: "@workflow/world-postgres" };
      const sandbox = { provider: "eden-docker" as const, protocol: 1 as const, egress: built.dockerSandbox.egress };
      checks.push(check("DOCKER-SANDBOX-POLICY", "passed", "The immutable build selects the exact internal Docker sandbox provider, compiled product and Eve/Postgres World pair."));
      candidate = { ...candidateMetadata(built, undefined), sandbox };
      const injection = await prepareEveRuntimeInjection(config, { mode: "preflight" });
      const runtime = await withEveDockerPostgresProbe(engine.socket, request.projectRoot, preparationEvidence, async (probe) => {
        const tested = await buildEveRuntimeImage({
          candidate: built, nodeImage: prepared.nodeImage, target: "docker", hostRequirements: DEFAULT_EVE_HOST_REQUIREMENTS,
          dockerHost: engine.socket, assertPinned: engine.assertPinned, bootNetwork: probe.network,
          bootPostgresUrl: probe.postgresUrl, bootProbeEvidence: preparationEvidence, runtimeInjection: injection,
          workflowWorld: "@workflow/world-postgres", publicOrigin: "http://127.0.0.1:8080", retainImage: true,
          sandboxCanaryExec: (id, options) => sandboxExec(engine, id, options),
        });
        checks.push(...tested.checks.map((value) => check(value.id, value.status === "pass" ? "passed" : "failed", value.reason, value.remediation ?? undefined)));
        const imageId = tested.image?.imageId;
        if (imageId !== undefined && DOCKER_IMAGE_ID.test(imageId) && tested.cleanup.imageRetained) {
          cleanup = async () => {
            const intent = await lstat(join(built.generationRoot, "intent.json")).then(() => true, (failure: NodeJS.ErrnoException) => failure.code !== "ENOENT");
            const aborted = await lstat(join(built.generationRoot, "aborted.json")).then((value) => value.isFile(), () => false);
            if (intent && !aborted) return;
            if (!(await discardEveRuntimeImage({ imageId, generationId: built.generationId, generationRoot: built.generationRoot,
              dockerHost: engine.socket, assertPinned: engine.assertPinned }))) throw dockerFailure("CLEANUP_UNVERIFIED", "The exact disposable sandbox runtime image was not proved absent.");
          };
          candidate = { ...candidateMetadata(built, imageId), sandbox };
        }
        if (!tested.deployable || !tested.cleanup.verified || tested.cleanup.imageIdentity !== "exact" ||
          !tested.cleanup.bootContainerRemoved || imageId === undefined || !DOCKER_IMAGE_ID.test(imageId)) {
          throw dockerFailure(tested.returnCode === "EVE_PACKAGE_READY" ? "EVE_BUILD_FAILED" : tested.returnCode,
            "The disposable sandbox runtime did not prove its compiled binding, boot, health and cleanup.");
        }
        if (selected.command === "preflight") await verifyEveDockerPostgres(engine.socket, selected.projectRoot, imageId, preparationEvidence, postgresUrl);
        const firstPort = selected.command === "deploy" && history.current === undefined
          ? await allocateEveDockerLoopbackPort(engine.socket, selected.projectRoot, imageId, preparationEvidence) : undefined;
        return { imageId, firstPort };
      });
      await config.revalidate();
      await revalidateEveRuntimeCandidate(built);
      await revalidateEveProjectCandidateInputs(built, runtimeConfigExclusion(config));
      const base: DockerCandidateResult = { command: `eden ${request.command}`, ok: true, target: "docker", environment: request.environment,
        name: request.name, checks, warnings, candidate };
      const preparedProductDigest = built.dockerSandbox.canary?.metadata.preparedSha256;
      if (preparedProductDigest === undefined) throw dockerFailure("EVE_DOCKER_SANDBOX_POLICY", "The verified candidate has no immutable compiled canary evidence.");
      if (request.command === "preflight") {
        await checkSandboxCapacity({ request, engine, history, writer: preparation.writer, nonce: preparationNonce });
        checks.push(check("DOCKER-SANDBOX-CAPACITY", "passed", "The pinned engine proves the required limits and current disk reserve; no workspace quota is claimed."));
        result = base;
      } else {
        const applied = await applySandboxTarget({ request, engine, history, candidate: built, runtimeConfig: config,
          imageId: runtime.imageId, firstPort: runtime.firstPort, providerVersion: policy.dockerProviderVersion,
          preparedProductDigest, result: base, writer: sandboxGenerationWriter(layout, built.generationRoot),
          onPromotion: (outcome) => { result = outcome; } });
        result = applied.result;
        error = applied.failure;
      }
    }
  } catch (failure: unknown) {
    error = dockerRunFailure(failure);
    if (failure instanceof EveTargetPointerReadError && request !== undefined) {
      error = dockerFailure(error.code, error.message,
        `Preserve the target evidence and inspect or repair its CURRENT entry and parent-directory read permissions, then run ${sandboxDestroyCommand(request)} from the built checkout with --project set to the original project.`);
    }
  } finally {
    try { await cleanup?.(); } catch (failure: unknown) { error ??= dockerRunFailure(failure); }
    if (lock !== undefined && request !== undefined) {
      const safe = await verifyDockerLayout(dockerLayout(request)).then(async () => (await lstat(lock!.path)).isFile()).catch(() => false);
      if (!safe || !(await releaseEveTargetLock(lock).catch(() => false))) {
        error ??= dockerFailure("EVE_DEPLOY_LOCK_RELEASE_UNPROVEN", "The exact sandbox project lock could not be verified released.");
      }
    }
  }
  if (error === undefined && result === undefined) error = dockerFailure("EVE_EXECUTION_FAILED", "No internal sandbox outcome was proved.");
  if (error !== undefined && /^EVE_DOCKER_SANDBOX_(?:BUSY|FENCED|OWNERSHIP|INDETERMINATE|INCOMPLETE|IO|TIMEOUT)$/u.test(error.code)) {
    const stopped = request !== undefined && error.remediation.includes(sandboxDestroyCommand(request));
    error = dockerFailure(error.code === "EVE_DOCKER_SANDBOX_OWNERSHIP" ? "EVE_DOCKER_OWNERSHIP_UNPROVEN" : "DEPLOY_INDETERMINATE",
      stopped ? error.message : "The sandbox broker refused a safe transaction proof; the exact resources and receipts are retained.",
      stopped ? error.remediation : request === undefined ? "Preserve the exact Docker sandbox evidence and resolve ownership before retrying the internal command." :
        `Resolve the recorded ownership and locks, then run ${sandboxDestroyCommand(request)} from the checkout with --project set to the selected project. Do not restart the predecessor.`);
  }
  if (error !== undefined && request !== undefined && ["DEPLOY_INDETERMINATE", "EVE_DOCKER_OWNERSHIP_UNPROVEN", "CLEANUP_UNVERIFIED",
    "EVE_DEPLOYMENT_FAILED", "EVE_DEPLOY_LOCK_RELEASE_UNPROVEN", "EVE_DESTROY_ABSENCE_UNPROVEN", "EVE_DESTROY_POINTER_UNCLEARED"].includes(error.code) &&
    !error.remediation.includes("transaction-driver.mjs destroy")) {
    error = dockerFailure(error.code, error.message,
      `Preserve the exact evidence and resolve the recorded ownership, local lock and daemon reservation, then run ${sandboxDestroyCommand(request)} from the checkout with --project set to the selected project. Do not restart the predecessor.`);
  }
  if (error !== undefined) {
    const id = error.code === "EVE_DOCKER_SANDBOX_ISOLATION" ? "DOCKER-SANDBOX-ISOLATION" :
      error.code === "EVE_DOCKER_SANDBOX_PROBE" ? "DOCKER-SANDBOX-PROBE" :
        ["EVE_DOCKER_SANDBOX_DISK", "EVE_DOCKER_SANDBOX_LIMIT"].includes(error.code) ? "DOCKER-SANDBOX-CAPACITY" : "DOCKER-SANDBOX-POLICY";
    checks.push(check(id, "failed", error.message, error.remediation));
  }
  try { writeEveDockerResult(invocation.command, invocation.json === true, stdout, stderr, { selectors: request, candidate, result, error, checks, warnings }); }
  finally { runtimeConfig?.dispose(); }
  return { error, resolved };
}

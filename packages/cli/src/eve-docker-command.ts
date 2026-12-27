import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

import {
  buildEveCandidate,
  candidateMetadata,
  checkEveCandidateInputs,
  DEFAULT_EVE_HOST_REQUIREMENTS,
  DEFAULT_EVE_NODE_IMAGE,
  EVE_VERSION_CHANGE_WARNING,
  EveCompiledAgentError,
  eveVersionChangeWarning,
  readCompiledAgent,
  runtimeConfigExclusion,
  untestedEveVersionWarning,
} from "./eve-candidate.js";
import { allChecksClear, check, EVE_AUTH_SCAFFOLD_WARNING, eveAuthScaffoldWarning, safeText } from "./eve-checks.js";
import { DOCKER_SANDBOX_RESERVED } from "./eve-docker-sandbox.js";
import type { EvePreflightCandidate, EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import { DOCKER_IMAGE_ID, directPostgresUrl, dockerFailure, unproven } from "./eve-docker-engine.js";
import { allocateEveDockerLoopbackPort, verifyEveDockerPostgres, withEveDockerPostgresProbe } from "./eve-docker-postgres.js";
import { dockerAgentOffline, processNamespace, reclaimDockerLock, settleInterruptedDocker } from "./eve-docker-recover.js";
import { dockerProvider, dockerRunFailure, requireDockerDeleteData, type DockerCandidateResult, type DockerDestroyResult } from "./eve-docker-provider.js";
import { dockerGenerationWriter, dockerLayout, dockerProjectId, nonce, verifyDockerLayout, writeDockerMutationIntent } from "./eve-docker-state.js";
import { createDockerEveProjectBuilder, revalidateEveProjectCandidateInputs, selectsDockerSandbox } from "./eve-packaging.js";
import { prepareEveRuntimeInjection, readEveRuntimeConfig, type EveRuntimeConfig } from "./eve-runtime-config.js";
import { buildEveRuntimeImage, discardEveRuntimeImage, revalidateEveRuntimeCandidate } from "./eve-runtime-image.js";
import {
  acquireEveTargetLock, eveTargetStateWriter, releaseEveTargetLock, removeBuildCopies, sweepBuildCopies, type EveTargetLock,
} from "./eve-target-state.js";
import { deriveEveTargetName, DOCKER_SOCKET_RISK, EveCliError, type EveCliCommand, type EveCliExecutionRequest, type EveCliInvocation } from "./eve.js";

const OPTIONS = { runtimeConfigLoader: (path: string, cwd: string) => readEveRuntimeConfig(path, { cwd }) };

async function dockerRequest(
  invocation: EveCliInvocation, cwd: string,
): Promise<EveCliExecutionRequest & { readonly command: "preflight" | "deploy" | "destroy" }> {
  if (invocation.command === "backup" || invocation.command === "restore") {
    throw dockerFailure("EVE_TARGET_INVALID", `eden ${invocation.command} is supported only with --target aws.`);
  }
  const lexical = resolve(cwd, invocation.projectRoot);
  const details = await lstat(lexical).catch(() => undefined);
  const projectRoot = await realpath(lexical).catch(() => undefined);
  if (details?.isDirectory() !== true || projectRoot === undefined) {
    throw dockerFailure("EVE_PROJECT_ROOT_INVALID", "The selected Eve project must be an existing, canonical directory.");
  }
  let name = invocation.name;
  if (name === undefined) {
    const manifest = await readFile(join(projectRoot, "package.json"), "utf8").then(
      (text) => {
        try {
          const value: unknown = JSON.parse(text);
          return typeof value === "object" && value !== null && "name" in value && typeof value.name === "string"
            ? value.name
            : undefined;
        } catch {
          return undefined;
        }
      },
      () => undefined,
    );
    name = deriveEveTargetName(manifest ?? basename(projectRoot));
  }
  return {
    command: invocation.command, cwd, projectRoot, environment: invocation.environment, name,
    ...(invocation.deleteData === true ? { deleteData: true } : {}),
    ...(invocation.envFile === undefined ? {} : { envFile: invocation.envFile }),
    ...(invocation.json === true ? { json: true } : {}),
  };
}

function dockerErrorCheck(checks: EvePreflightCheck[], error: EveCliError) {
  const id = ({
    EVE_DOCKER_DAEMON_UNAVAILABLE: "DOCKER-DAEMON",
    EVE_DOCKER_ENGINE_MISMATCH: "DOCKER-DAEMON",
    EVE_DOCKER_WORLD_REQUIRED: "DOCKER-WORLD",
    EVE_DOCKER_POSTGRES_UNAVAILABLE: "DOCKER-WORLD",
    EVE_DOCKER_DATABASE_SHARED: "DOCKER-WORLD",
    EVE_DOCKER_PORT_UNAVAILABLE: "DOCKER-PORT",
    EVE_DOCKER_OWNERSHIP_UNPROVEN: "DOCKER-OWNERSHIP",
  } as Readonly<Record<string, string>>)[error.code];
  if (id === undefined) return;
  const value = check(id, "failed", safeText(error.message), error.remediation);
  const index = checks.findIndex((entry) => entry.id === id);
  if (index === -1) checks.push(value);
  else checks[index] = value;
}

interface DockerOutcome {
  readonly selectors?: Pick<EveCliExecutionRequest, "environment" | "name"> | undefined;
  readonly candidate?: EvePreflightCandidate | null;
  readonly result?: DockerCandidateResult | DockerDestroyResult | undefined;
  readonly error?: EveCliError | undefined;
  readonly checks?: readonly EvePreflightCheck[];
  readonly warnings?: readonly EvePreflightWarning[];
}

function requireSocketConsent({ command, allowDockerSocket }: EveCliInvocation): void {
  if (command !== "deploy" || allowDockerSocket === true) return;
  throw dockerFailure("EVE_SANDBOX_PROVIDER", `DockerSandbox needs --allow-docker-socket. ${DOCKER_SOCKET_RISK}`,
    "Rerun eden deploy --target docker with --allow-docker-socket if you accept that, or use JustBash. The sandbox's network is your project's choice; use networkPolicy deny-all unless it needs the network.");
}

export async function runEveDockerCommand(
  invocation: EveCliInvocation,
  cwd: string,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): Promise<{ error: EveCliError | undefined; resolved: { eveVersion?: string; world?: string } }> {
  const { command, json } = invocation;
  let request: (EveCliExecutionRequest & { readonly command: "preflight" | "deploy" | "destroy" }) | undefined;
  let lock: EveTargetLock | undefined;
  let runtimeConfig: EveRuntimeConfig | undefined;
  let candidate: EvePreflightCandidate | null = null;
  let result: DockerCandidateResult | DockerDestroyResult | undefined;
  let error: EveCliError | undefined;
  let resolved: { eveVersion?: string; world?: string } = {};
  const checks: EvePreflightCheck[] = [];
  const warnings: EvePreflightWarning[] = [];
  let cleanup: (() => Promise<void>) | undefined;
  let buildRoot: string | undefined;
  try {
    request = await dockerRequest(invocation, cwd);
    const selected = request;
    const layout = dockerLayout(request);
    await verifyDockerLayout(layout);
    /** Takes the project lock and finishes what a dead run left. Nothing is removed before this. */
    const takeOver = async () => {
      const lockPath = join(layout.lockRoot, `${layout.pointerKey}.lock`);
      const namespace = await processNamespace();
      const acquire = () => acquireEveTargetLock(layout, layout.pointerKey,
        () => `${JSON.stringify({ pid: process.pid, namespace, command, target: "docker", nonce: nonce() })}\n`,
        () => dockerFailure("EVE_DEPLOY_BUSY", "This project already has a Docker mutation lock.",
          "Wait for the other eden run to finish, then rerun. If you think none is running, check this machine and every " +
          "container and machine that can open this folder: ps ax | grep '[e]den' must show no eden deploy or destroy. " +
          `Then run: rm '${lockPath.replaceAll("'", "'\\''")}' and rerun the same eden command.`));
      lock = await acquire().catch(async (failure: unknown) => {
        if (!(await reclaimDockerLock(lockPath))) throw failure;
        return acquire();
      });
      await verifyDockerLayout(layout);
      warnings.push(...await settleInterruptedDocker(selected, selected.command !== "destroy" ? undefined
        : (records) => requireDockerDeleteData(records, selected.deleteData)));
    };
    if (request.command === "destroy") {
      await takeOver();
      await dockerProvider.destroy(request, {}, checks, eveTargetStateWriter(layout),
        (outcome) => { result = outcome; },
        (code, message, remediation) => { throw dockerFailure(code, message, remediation); });
      if (result !== undefined && warnings.length > 0) result = { ...result, warnings: [...result.warnings, ...warnings] };
    } else {
      const base = { command: `eden ${request.command}` as const, target: "docker" as const, environment: request.environment, name: request.name };
      const options = { ...OPTIONS, allowDockerSandbox: true };
      const inputs = await checkEveCandidateInputs(request, options);
      runtimeConfig = inputs.runtimeConfig;
      checks.push(...inputs.checks);
      warnings.push(...inputs.warnings);
      // A deploy says it now, before the build; --json keeps stdout for the one object.
      const scaffold = await eveAuthScaffoldWarning(request.projectRoot, "Docker");
      if (scaffold !== undefined) {
        warnings.push(scaffold);
        if (request.command === "deploy") {
          stderr(`! ${scaffold.id} — ${scaffold.message}`);
          stderr(`  → ${scaffold.remediation}`);
        }
      }
      const access = await dockerProvider.checkAccess(request, {}, inputs);
      checks.push(...access.checks);
      warnings.push(...access.warnings);
      if (!allChecksClear(checks) || runtimeConfig === undefined) {
        throw dockerFailure("EVE_PREFLIGHT_FAILED", "The Docker input checks did not pass.");
      }
      const { scope } = access;
      const sandbox = await selectsDockerSandbox(request.projectRoot);
      if (sandbox) {
        requireSocketConsent(invocation);
        if (runtimeConfig.seam.variableNames.some((name) => DOCKER_SANDBOX_RESERVED.test(name))) {
          throw dockerFailure("EVE_ENV_RESERVED_VARIABLE", "The explicit env file contains a variable reserved for Eden's DockerSandbox.");
        }
      }
      if (request.command === "deploy") await takeOver();
      const preparationNonce = nonce();
      const generationId = request.command === "deploy" ? `docker-${preparationNonce}` : `preflight-${randomUUID()}`;
      buildRoot = join(layout.generationsRoot, generationId);
      const preparationWriter = await writeDockerMutationIntent(layout, "preparations", preparationNonce, {
        schemaVersion: 1, target: "docker", status: "intent", operation: "prepare",
        engineId: scope.id, projectId: dockerProjectId(request.projectRoot), generationId, nonce: preparationNonce,
      });
      const preparationEvidence = { engineId: scope.id, nonce: preparationNonce, writer: preparationWriter };
      await scope.assertPinned();
      const prepared = await buildEveCandidate(request, {
        allowDockerSandbox: true,
        generationId,
        builder: createDockerEveProjectBuilder({
          nodeImage: DEFAULT_EVE_NODE_IMAGE,
          scope: { socket: scope.socket, engineId: scope.id, assertPinned: scope.assertPinned, writer: preparationWriter },
        }),
      }, layout.generationsRoot, runtimeConfig, checks);
      const built = prepared.packaging.candidate;
      await prepared.discardPackagingImage();
      if (built === null || !prepared.packaging.deployable || !allChecksClear(checks)) {
        if (prepared.packaging.returnCode === "CLEANUP_UNVERIFIED") {
          throw dockerFailure("CLEANUP_UNVERIFIED", "The scoped Docker packaging cleanup could not be proved.",
            prepared.packaging.error?.remediation);
        }
        throw dockerFailure("EVE_BUILD_FAILED", "The immutable Docker candidate could not be built.");
      }
      candidate = candidateMetadata(built, undefined);
      // The module can change between the source check and the snapshot; the built project is what gets the socket.
      if (built.dockerSandbox === true) requireSocketConsent(invocation);
      await scope.assertPinned();
      let compiled;
      try {
        compiled = await readCompiledAgent(built);
      } catch (error) {
        if (!(error instanceof EveCompiledAgentError)) throw error;
        throw dockerFailure(error.code, error.message, error.remediation);
      }
      const workflowWorld = compiled.world;
      const untested = untestedEveVersionWarning(built.eveVersion);
      if (untested !== undefined) warnings.push(untested);
      resolved = { eveVersion: built.eveVersion, world: workflowWorld ?? "local" };
      const inspection = await dockerProvider.inspectTarget(request, {}, {
        scope, candidate: built, workflowWorld, compiled, projectId: prepared.packaging.project?.projectId, runtimeConfig, warnings,
      });
      checks.push(...inspection.checks);
      warnings.push(...inspection.warnings);
      const exact = await inspection.readExact();
      if (exact.target === undefined) {
        checks.push(...exact.failureChecks());
        unproven("The exact Docker target could not be inspected.");
      }
      checks.push(...exact.checks);
      const deployedEve = exact.target.history.current?.intent.eveVersion;
      const reportEveUpdate = (openConversations?: number) => {
        const warning = eveVersionChangeWarning(deployedEve, built.eveVersion, openConversations);
        if (warning === undefined) return;
        warnings.push(warning);
        // A deploy says it now, before it changes anything; --json keeps stdout for the one object.
        if (selected.command === "deploy") {
          stderr(`! ${warning.id} — ${warning.message}`);
          stderr(`  → ${warning.remediation}`);
        }
      };
      const injection = await prepareEveRuntimeInjection(runtimeConfig, { mode: "preflight" });
      const postgres = runtimeConfig.withProtectedValues((values) => directPostgresUrl(values.WORKFLOW_POSTGRES_URL));
      const runtime = await withEveDockerPostgresProbe(scope.socket, request.projectRoot, preparationEvidence, async (probe) => {
        await scope.assertPinned();
        const tested = await buildEveRuntimeImage({
          candidate: built, nodeImage: prepared.nodeImage, hostRequirements: DEFAULT_EVE_HOST_REQUIREMENTS,
          dockerHost: scope.socket, assertPinned: scope.assertPinned,
          bootNetwork: probe.network, bootPostgresUrl: probe.postgresUrl,
          bootProbeEvidence: preparationEvidence,
          runtimeInjection: injection, workflowWorld: "@workflow/world-postgres",
          publicOrigin: "http://127.0.0.1:8080", retainImage: true,
        });
        checks.push(...tested.checks.map((item) => check(
          item.id, item.status === "pass" ? "passed" : "failed", item.reason, item.remediation ?? undefined,
        )));
        const imageId = tested.image?.imageId;
        if (imageId !== undefined && DOCKER_IMAGE_ID.test(imageId) && tested.cleanup.imageRetained) {
          cleanup = async () => {
            const intent = join(built.generationRoot, "intent.json");
            const hasIntent = await lstat(intent).then(() => true, (failure: NodeJS.ErrnoException) => failure.code !== "ENOENT");
            const aborted = await lstat(join(built.generationRoot, "aborted.json")).then((value) => value.isFile(), () => false);
            if (hasIntent && !aborted) return;
            await scope.assertPinned();
            if (!(await discardEveRuntimeImage({
              imageId, generationId: built.generationId, generationRoot: built.generationRoot,
              dockerHost: scope.socket, assertPinned: scope.assertPinned,
            }))) {
              throw dockerFailure("CLEANUP_UNVERIFIED", "The exact disposable Docker image was not verified absent.");
            }
          };
          candidate = candidateMetadata(built, imageId);
        }
        if (!tested.deployable || !tested.cleanup.verified || tested.cleanup.imageIdentity !== "exact" ||
          !tested.cleanup.bootContainerRemoved || imageId === undefined || !DOCKER_IMAGE_ID.test(imageId)) {
          throw dockerFailure(tested.returnCode === "EVE_PACKAGE_READY" ? "EVE_BUILD_FAILED" : tested.returnCode,
            "The disposable Docker runtime did not prove boot, exact image identity, health and cleanup.");
        }
        if (selected.command === "preflight") {
          reportEveUpdate(await verifyEveDockerPostgres(
            scope.socket, selected.projectRoot, imageId, preparationEvidence, postgres, deployedEve));
        }
        const firstPort = selected.command === "deploy" && exact.target?.history.current === undefined
          ? await allocateEveDockerLoopbackPort(scope.socket, selected.projectRoot, imageId, preparationEvidence)
          : undefined;
        return { ok: true, checks, imageDigest: imageId, imageReference: imageId, cleanup: tested.cleanup, firstPort };
      });
      await scope.assertPinned();
      await revalidateEveRuntimeCandidate(built);
      await revalidateEveProjectCandidateInputs(built, runtimeConfigExclusion(runtimeConfig));
      await runtimeConfig.revalidate();
      if (sandbox) {
        warnings.push({
          id: "EVE_DOCKER_SANDBOX_SCRATCH",
          message: "Files in a DockerSandbox are scratch: they live in Docker containers, which pruning Docker deletes. There is no disk limit.",
          remediation: "Keep anything you need outside the sandbox.",
        });
      }
      const preflight: DockerCandidateResult = { ...base, ok: true, checks, warnings, candidate };
      if (request.command === "preflight") result = preflight;
      else {
        const applied = await dockerProvider.apply(request, {}, {
          verified: { candidate: built, projectId: prepared.packaging.project?.projectId ?? "", runtimeEvidence: runtime, runtimeConfig, workflowWorld },
          target: {
            ...exact.target, ...(runtime.firstPort === undefined ? {} : { firstPort: runtime.firstPort }),
            ...(deployedEve === undefined ? {} : { eveUpdate: { from: deployedEve, report: reportEveUpdate } }),
          },
          result: preflight, state: dockerGenerationWriter(layout, built.generationRoot),
          onPromotion: (outcome) => { result = outcome; },
        });
        result = applied.result;
        error = applied.failure;
      }
    }
  } catch (failure: unknown) {
    error = dockerRunFailure(failure);
  } finally {
    if (error !== undefined && request?.command === "deploy" && lock !== undefined &&
      await dockerAgentOffline(request).catch(() => false)) {
      error = new EveCliError({
        code: error.code, source: "docker", diagnostics: error.diagnostics,
        message: `${error.message} The agent is offline.`,
        remediation: `${error.remediation} The agent stays offline until a deploy succeeds${
          error.code === "EVE_DEPLOY_BUSY" ? "." : ", so rerun the same eden deploy now."}`,
      });
    }
    try {
      await cleanup?.();
    } catch (failure: unknown) {
      error ??= dockerRunFailure(failure);
    }
    if (command === "preflight" && buildRoot !== undefined) await removeBuildCopies(buildRoot);
    else if (error === undefined && request !== undefined) {
      // A deploy or destroy that is proved: nothing reads the copies of a finished generation again.
      if (buildRoot !== undefined) await removeBuildCopies(buildRoot);
      await sweepBuildCopies(dockerLayout(request).generationsRoot);
    }
    if (lock !== undefined && request !== undefined) {
      const { path } = lock;
      const safe = await verifyDockerLayout(dockerLayout(request)).then(async () => (await lstat(path)).isFile()).catch(() => false);
      if (!safe || !(await releaseEveTargetLock(lock).catch(() => false))) {
        error ??= dockerFailure("EVE_DEPLOY_LOCK_RELEASE_UNPROVEN", "The exact Docker project lock could not be verified released.");
      }
    }
  }
  if (error === undefined && result === undefined) error = dockerFailure("EVE_EXECUTION_FAILED", "No Docker outcome was proved.");
  if (error !== undefined) dockerErrorCheck(checks, error);
  try {
    writeEveDockerResult(command, json === true, stdout, stderr, { selectors: request, candidate, result, error, checks, warnings });
  } finally {
    runtimeConfig?.dispose();
  }
  return { error, resolved };
}

export function writeEveDockerResult(
  command: EveCliCommand,
  json: boolean,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  { selectors, candidate = null, result, error, checks = [], warnings = [] }: DockerOutcome,
): void {
  const output = {
    command: `eden ${command}`, target: "docker" as const,
    environment: selectors?.environment ?? null, name: selectors?.name ?? null,
    ...(command === "destroy" ? { status: "failed", retainedImages: [] } : { candidate }),
    ...result,
    checks: (result?.checks ?? checks).map(({ message, remediation, ...value }) =>
      ({ ...value, message: safeText(message), ...(remediation === undefined ? {} : { remediation: safeText(remediation) }) })),
    warnings: (result?.warnings ?? warnings).map(({ message, remediation, ...value }) =>
      ({ ...value, message: safeText(message), ...(remediation === undefined ? {} : { remediation: safeText(remediation) }) })),
    ok: error === undefined,
    ...(error !== undefined && result?.command === "eden destroy" ? { status: "indeterminate" } : {}),
    ...(error === undefined ? {} : {
      error: {
        code: error.code, message: safeText(error.message), remediation: safeText(error.remediation),
        source: safeText(error.source ?? "docker"),
        diagnostics: error.diagnostics.map(({ code, message, source }) => ({
          code, message: safeText(message), ...(source === undefined ? {} : { source: safeText(source) }),
        })),
      },
    }),
  };
  // A deploy already printed these warnings, before it changed anything.
  const unsaid = output.warnings.filter(({ id }) =>
    command !== "deploy" || (id !== EVE_VERSION_CHANGE_WARNING && id !== EVE_AUTH_SCAFFOLD_WARNING));
  const warningLines = unsaid.flatMap(({ id, message, remediation }) => [
    `! ${id} — ${message}`,
    ...(remediation === undefined ? [] : [`  → ${remediation}`]),
  ]);
  if (json) stdout(JSON.stringify(output));
  else if (error === undefined) {
    stdout(`${output.command}: Docker target ${output.name} completed.`);
    const removed = result !== undefined && "removedSandbox" in result ? result.removedSandbox : undefined;
    if (removed !== undefined) {
      stdout(`Removed sandbox containers: ${removed.containers.join(", ") || "none"}. Removed templates: ${removed.templates.join(", ") || "none"}.`);
      if (removed.keptTemplates.length > 0) {
        stdout(`Kept templates that a container Eden did not make still uses: ${removed.keptTemplates.join(", ")}.`);
      }
    }
    for (const line of warningLines) stdout(line);
  } else {
    if (command !== "destroy") {
      for (const { id, status, message, remediation } of output.checks) {
        if (status !== "failed" && status !== "blocked") continue;
        stderr(`✗ ${id} — ${message}`);
        if (remediation !== undefined) stderr(`  → ${remediation}`);
      }
    }
    for (const line of warningLines) stderr(line);
    stderr(`${error.code}: ${safeText(error.message)}\n  → ${safeText(error.remediation)}`);
  }
}

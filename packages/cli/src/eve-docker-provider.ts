import { createServer } from "node:net";

import { checkEveWorldPairing, readInstalledManifest, runtimeConfigExclusion } from "./eve-candidate.js";
import { check } from "./eve-checks.js";
import type { EvePreflightCandidate, EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import {
  DOCKER_IMAGE_ID,
  DOCKER_SESSIONS,
  directPostgresUrl,
  dockerDatabaseFingerprint,
  dockerFailure,
  dockerRuntimeNames,
  selectDockerEngine,
  unproven,
  type DockerEngine,
} from "./eve-docker-engine.js";
import { bootstrapEveDockerPostgres, EveDockerPostgresError, verifyEveDockerPostgres } from "./eve-docker-postgres.js";
import {
  createDockerDependencies,
  createDockerService,
  inspectNetwork,
  inspectService,
  inspectVolume,
  proveConsumers,
  proveDockerDatabaseAvailable,
  proveDockerHealth,
  proveInventory,
  removeDockerService,
  reserveDockerTarget,
  retireDockerImage,
  stopDockerService,
  type DockerRetainedImage,
} from "./eve-docker-resources.js";
import {
  claimSandboxEngine,
  inspectSandboxClaim,
  prepareSandboxTemplate,
  removeSandbox,
  type DockerSandboxRemoval,
} from "./eve-docker-sandbox.js";
import {
  dockerPreparationProbeReferences,
  dockerEvidence,
  dockerGenerationWriter,
  dockerLayout,
  dockerProjectId,
  dockerResourceNames,
  nonce,
  ownsPort,
  readDockerHistory,
  writeDockerMutationIntent,
  type DockerHistory,
  type DockerIntent,
  type DockerRecord,
} from "./eve-docker-state.js";
import { revalidateEveProjectCandidateInputs } from "./eve-packaging.js";
import type { EveTargetProvider } from "./eve-provider.js";
import { revalidateEveRuntimeCandidate } from "./eve-runtime-image.js";
import { EveRuntimeConfigError } from "./eve-runtime-config.js";
import { EveCliError, type EveCliEnvironment } from "./eve.js";

export interface DockerDeployment {
  readonly status: "deployed";
  readonly origin: string;
  readonly container: { readonly id: string; readonly name: string };
  readonly volume: { readonly name: string; readonly mount: typeof DOCKER_SESSIONS };
  readonly network: { readonly id: string; readonly name: string };
  readonly imageId: string;
}

interface DockerResult<Command extends string> {
  readonly command: Command;
  readonly ok: boolean;
  readonly target: "docker";
  readonly environment: EveCliEnvironment;
  readonly name: string;
  readonly checks: readonly EvePreflightCheck[];
  readonly warnings: readonly EvePreflightWarning[];
}

export interface DockerCandidateResult extends DockerResult<"eden preflight" | "eden deploy"> {
  readonly candidate: EvePreflightCandidate | null;
  readonly deployment?: DockerDeployment;
  readonly retainedImages?: readonly DockerRetainedImage[];
}

export interface DockerDestroyResult extends DockerResult<"eden destroy"> {
  readonly status: "absent" | "destroyed" | "failed" | "indeterminate";
  readonly retainedImages: readonly DockerRetainedImage[];
  readonly removedSandbox?: DockerSandboxRemoval;
}

interface DockerTarget {
  readonly engine: DockerEngine;
  readonly history: DockerHistory;
  readonly workflowWorldVersion: string;
  readonly firstPort?: number;
  /** Set by a deploy: reports a change of Eve version once the database check has run, before anything changes. */
  readonly eveUpdate?: { readonly from: string; readonly report: (openConversations: number | undefined) => void };
}

function sameHistory(before: DockerHistory, after: DockerHistory) {
  return before.pointer === after.pointer && JSON.stringify(before.records) === JSON.stringify(after.records);
}

async function assertLoopbackPortAvailable(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once("error", () => reject(dockerFailure(
      "EVE_DOCKER_PORT_UNAVAILABLE", "The recorded loopback port is not available.",
    )));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve()));
  });
}

/** Destroy's consent for a DockerSandbox target, checked before anything is removed. */
export function requireDockerDeleteData(records: readonly DockerRecord[], deleteData: boolean | undefined): void {
  const live = records.filter((entry) => !entry.destroyed);
  const sandboxed = live.some((entry) => entry.intent.sandbox !== undefined);
  if (sandboxed && deleteData !== true) {
    throw dockerFailure("EVE_DOCKER_DELETE_DATA_REQUIRED", "This target's sandbox containers hold the agent's files; destroy deletes them permanently.");
  }
  if (!sandboxed && live.length > 0 && deleteData === true) {
    throw dockerFailure("EVE_OPTION_UNKNOWN", "The --delete-data option is for DockerSandbox targets; this target is not one.",
      "Rerun eden destroy --target docker without --delete-data.");
  }
}

export function dockerRetainedWarnings(retained: readonly DockerRetainedImage[]): EvePreflightWarning[] {
  if (retained.length === 0) return [];
  const warning = dockerFailure("EVE_DOCKER_IMAGES_RETAINED", "One or more exact Docker image IDs were retained.");
  return [{ id: warning.code, message: warning.message, remediation: warning.remediation }];
}

/** Generations a deploy started and never promoted; undefined when the promoted chain itself is broken. */
function unpromotedRecords(history: DockerHistory): DockerRecord[] | undefined {
  const live = history.records.filter((entry) => !entry.destroyed);
  const chain = new Set<DockerRecord>();
  let cursor = history.current;
  while (cursor !== undefined) {
    if (chain.has(cursor) || cursor.destroyed || cursor.port === undefined) return undefined;
    chain.add(cursor);
    cursor = live.find((entry) => entry.intent.generationId === cursor?.intent.priorGenerationId);
  }
  return live.filter((entry) => !chain.has(entry));
}

export const dockerProvider: EveTargetProvider<DockerEngine, DockerTarget, DockerCandidateResult, DockerDestroyResult> = {
  async checkAccess(request, _options, { runtimeConfig, envFileRead }) {
    const scope = await selectDockerEngine(request.projectRoot);
    await readDockerHistory(dockerLayout(request), request, scope.id);
    if (envFileRead && runtimeConfig !== undefined) dockerRuntimeNames(runtimeConfig.seam.variableNames);
    if (envFileRead) {
      const fingerprint = dockerDatabaseFingerprint(directPostgresUrl(runtimeConfig?.withProtectedValues((values) => values.WORKFLOW_POSTGRES_URL)));
      if (request.command === "deploy") {
        await proveDockerDatabaseAvailable(scope, request, dockerProjectId(request.projectRoot), fingerprint);
      }
    }
    return {
      scope,
      checks: [check("DOCKER-DAEMON", "passed", "The selected Docker engine is a pinned local Linux daemon.")],
      warnings: [],
    };
  },

  async inspectTarget(request, _options, { scope, candidate, workflowWorld }) {
    const pairing = await checkEveWorldPairing(candidate, workflowWorld);
    const workflowWorldVersion = (await readInstalledManifest(candidate.snapshotRoot, "@workflow/world-postgres"))?.version;
    if (workflowWorld !== "@workflow/world-postgres" || pairing?.status !== "passed" || typeof workflowWorldVersion !== "string") {
      throw dockerFailure("EVE_DOCKER_WORLD_REQUIRED", "The compiled project does not prove an Eve-compatible Postgres World.");
    }
    return {
      checks: [check("DOCKER-WORLD", "passed", "The compiled Postgres World pairs with the installed Eve build."), pairing],
      warnings: [],
      async readExact() {
        const history = await readDockerHistory(dockerLayout(request), request, scope.id);
        const containers = await proveInventory(scope, request, history);
        const unpromoted = unpromotedRecords(history);
        if (unpromoted === undefined) {
          throw dockerFailure("DEPLOY_INDETERMINATE",
            "The records of the promoted Docker generations disagree; Eden cannot tell which version to keep.",
            "Keep .eden/eve-deploy/providers/docker/. Running eden destroy --target docker deletes this target's conversation volume.");
        }
        const { current } = history;
        const sandbox = candidate.dockerSandbox === true;
        if (current !== undefined && (current.intent.sandbox !== undefined) !== sandbox) {
          throw dockerFailure("EVE_SANDBOX_PROVIDER",
            `This target was deployed with ${sandbox ? "another sandbox" : "DockerSandbox"}, and its sessions' files cannot move to ${sandbox ? "DockerSandbox" : "another sandbox"}.`,
            "Deploy this project under a new --name with its own database, or restore the earlier sandbox module. Copy out files you need before destroying the old target.");
        }
        if (!sandbox && current === undefined && unpromoted.some((entry) => entry.intent.sandbox !== undefined)) {
          throw dockerFailure("EVE_SANDBOX_PROVIDER",
            "An interrupted first deploy of this target used DockerSandbox, and another sandbox would delete its sandbox containers.",
            "Restore the DockerSandbox module and rerun eden deploy, or run eden destroy --target docker --delete-data and deploy again.");
        }
        if (sandbox) await inspectSandboxClaim(scope, current?.intent.instance ?? unpromoted[0]?.intent.instance);
        const currentService = current?.containerId === undefined ? undefined : containers.get(current.containerId);
        const abandoned = new Set(unpromoted.map((entry) => entry.containerId));
        if ([...containers.values()].some((container) => container.id !== current?.containerId && !abandoned.has(container.id) &&
          (container.running || container.restart === "unless-stopped"))) {
          unproven("A non-current service is running or can restart; Eden won't start another queue consumer.");
        }
        if (current !== undefined) {
          if (
            currentService === undefined || current.port === undefined ||
            !(await inspectVolume(scope, current)) || !(await inspectNetwork(scope, current, new Set(containers.keys())))
          ) unproven("The current Docker target did not prove its exact container, network, volume and recorded port.");
          if (!currentService.running && ![...containers.values()].some((entry) => abandoned.has(entry.id) && entry.running)) {
            await assertLoopbackPortAvailable(current.port);
          }
        }
        return {
          checks: [
            check("DOCKER-OWNERSHIP", "passed", "The local generation evidence agrees with the pinned Docker inventory."),
            check("DOCKER-PORT", "passed", current === undefined
              ? "Docker will choose one loopback port for the first deployment and bind it explicitly."
              : "The recorded loopback port is retained; Docker's bind is authoritative."),
          ],
          target: { engine: scope, history, workflowWorldVersion },
        };
      },
    };
  },

  async apply(request, _options, { verified, target, result, state, onPromotion }) {
    const { candidate, runtimeConfig, runtimeEvidence } = verified;
    const { engine, history } = target;
    const layout = dockerLayout(request);
    const before = await readDockerHistory(layout, request, engine.id);
    if (!sameHistory(history, before)) unproven("The Docker target changed between inspection and apply.");
    const imageId = runtimeEvidence.imageDigest;
    if (runtimeConfig === undefined || imageId === undefined || !DOCKER_IMAGE_ID.test(imageId)) {
      unproven("The exact retained image and explicit runtime configuration are required for Docker apply.");
    }
    const previous = history.current;
    const requestedPort = previous?.port ?? target.firstPort;
    if (!ownsPort(requestedPort)) unproven("The durable service requires an exact loopback port selected by Docker.");
    const abandoned = unpromotedRecords(history) ?? [];
    const settled = { ...history, records: history.records.filter((entry) => !abandoned.includes(entry)) };
    // A first deploy that was interrupted keeps its instance, so its network, volume and sandbox claim are reused.
    const kept = previous ?? abandoned.find((entry) => entry.volumeCreated) ?? abandoned.find((entry) => entry.networkId) ?? abandoned[0];
    const adopted = previous === undefined && abandoned.length > 0;
    const instance = kept?.intent.instance ?? nonce();
    const releaseId = nonce();
    const postgresUrl = runtimeConfig.withProtectedValues((values) => directPostgresUrl(values.WORKFLOW_POSTGRES_URL));
    const intent: DockerIntent = {
      schemaVersion: 1,
      target: "docker",
      status: "intent",
      projectId: dockerProjectId(request.projectRoot),
      environment: request.environment,
      name: request.name,
      instance,
      engineId: engine.id,
      generationId: candidate.generationId,
      releaseId,
      reservationNonce: nonce(),
      sourceDigest: candidate.sourceDigest,
      outputDigest: candidate.generatedOutput.outputDigest,
      eveVersion: candidate.eveVersion,
      workflowWorld: "@workflow/world-postgres",
      workflowWorldVersion: target.workflowWorldVersion,
      databaseFingerprint: dockerDatabaseFingerprint(postgresUrl),
      runtimeVariableNames: runtimeConfig.seam.variableNames,
      imageId,
      ...dockerResourceNames({ ...request, instance }, releaseId),
      volumeBirth: kept?.intent.volumeBirth ?? nonce(),
      mount: DOCKER_SESSIONS,
      inheritedNetworkId: previous?.networkId ?? null,
      host: "127.0.0.1",
      requestedPort,
      priorGenerationId: previous?.intent.generationId ?? null,
      priorContainerId: previous?.containerId ?? null,
      ...(candidate.dockerSandbox === true ? { sandbox: "docker" as const } : {}),
    };
    await runtimeConfig.revalidate();
    await revalidateEveProjectCandidateInputs(candidate, runtimeConfigExclusion(runtimeConfig));
    await dockerEvidence(state, "intent", intent);
    const probeEvidence = { engineId: engine.id, nonce: intent.reservationNonce, writer: state };
    const reservation = await reserveDockerTarget(engine, intent, intent.reservationNonce, imageId, state)
      .catch(async (error: unknown) => {
        if (error instanceof EveCliError && error.code === "EVE_DEPLOY_BUSY") {
          await dockerEvidence(state, "aborted", { status: "reservation-refused" });
        }
        throw error;
      });
    let record: DockerRecord = {
      root: candidate.generationRoot,
      intent,
      volumeCreated: previous !== undefined || abandoned.some((entry) => entry.volumeCreated),
      networkId: previous?.networkId ?? abandoned.find((entry) => entry.networkId)?.networkId,
      containerId: undefined,
      port: undefined,
      destroyed: false,
    };
    let promoted: DockerCandidateResult | undefined;
    let failure: EveCliError | undefined;
    let promotionUncertain = false;
    let postgresVerified = false;
    const retainedImages: DockerRetainedImage[] = [];
    try {
      if (adopted && record.networkId !== undefined) {
        await dockerEvidence(state, "network", { id: record.networkId, name: intent.networkName });
      }
      if (adopted && record.volumeCreated) await dockerEvidence(state, "volume", { name: intent.volumeName, birth: intent.volumeBirth });
      const locked = await readDockerHistory(layout, request, engine.id);
      const prior = { ...locked, records: locked.records.filter((entry) => entry.root !== record.root) };
      if (!sameHistory(history, prior)) unproven("The Docker state changed before daemon-wide reservation.");
      const consumers = await proveInventory(engine, request, locked, reservation.id);
      if (previous === undefined) {
        const networkId = await createDockerDependencies(engine, record, state, new Set(consumers.keys()));
        record = { ...record, networkId, volumeCreated: true };
      }
      if (
        record.networkId === undefined || !(await inspectVolume(engine, record)) ||
        !(await inspectNetwork(engine, record, new Set(consumers.keys())))
      ) unproven("The exact Docker volume and private network were unavailable for apply.");
      const networkId = record.networkId;
      const open = await verifyEveDockerPostgres(
        engine.socket, request.projectRoot, imageId, probeEvidence, postgresUrl, target.eveUpdate?.from);
      target.eveUpdate?.report(open);
      await proveDockerDatabaseAvailable(engine, request, intent.projectId, intent.databaseFingerprint);
      postgresVerified = true;
      await engine.assertPinned();
      if (intent.sandbox !== undefined) {
        await claimSandboxEngine(engine, intent, request.projectRoot);
        await runtimeConfig.withProtectedValues((values) => prepareSandboxTemplate(engine, intent, candidate.snapshotRoot, values));
      }
      for (const dead of abandoned) {
        await removeDockerService(engine, dead);
        await dockerEvidence(dockerGenerationWriter(layout, dead.root), "aborted", { status: "not-promoted", instance });
      }
      if (previous !== undefined) await stopDockerService(engine, previous);
      await bootstrapEveDockerPostgres(engine.socket, request.projectRoot, imageId, probeEvidence, postgresUrl);
      await runtimeConfig.revalidate();
      const original = previous === undefined ? undefined : await inspectService(engine, previous);
      if (previous !== undefined && (original?.running !== false || original.restart === "unless-stopped")) {
        unproven("The predecessor is not verified stopped with restart disabled; the replacement was not started.");
      }
      await proveConsumers(engine, record, new Set(consumers.keys()));
      if (!(await inspectVolume(engine, record)) || !(await inspectNetwork(engine, record, new Set(consumers.keys())))) {
        unproven("The exact Docker volume and private network changed before the service create.");
      }
      const containerId = await runtimeConfig.withProtectedValues((values) => createDockerService(engine, record, {
        ...values,
        WORKFLOW_LOCAL_BASE_URL: "http://127.0.0.1:8080",
      }, state));
      record = { ...record, containerId };
      if (!(await inspectVolume(engine, record))) unproven("The recorded Docker volume was unavailable after service create.");
      await engine.mutate(["start", containerId]);
      const started = await inspectService(engine, record);
      if (started?.running !== true || started.port === undefined) {
        unproven("The exact new service did not prove its running loopback port.");
      }
      const { port } = started;
      await dockerEvidence(state, "binding", { containerId, port });
      const origin = `http://127.0.0.1:${port}`;
      await proveDockerHealth(origin);
      await runtimeConfig.revalidate();
      await revalidateEveRuntimeCandidate(candidate);
      await revalidateEveProjectCandidateInputs(candidate, runtimeConfigExclusion(runtimeConfig));
      const afterStart = await readDockerHistory(layout, request, engine.id);
      if (!sameHistory(settled, { ...afterStart, records: afterStart.records.filter((entry) => entry.root !== record.root) })) {
        unproven("The prior Docker state or CURRENT changed before promotion.");
      }
      await proveInventory(engine, request, afterStart, reservation.id);
      if (previous !== undefined && (await inspectService(engine, previous))?.running !== false) {
        unproven("The exact predecessor was not verified stopped before promotion.");
      }
      await dockerEvidence(state, "deployed", { status: "deployed", containerId, port, origin });
      const ready = await inspectService(engine, record);
      if (ready?.running !== true || ready.port !== port) unproven("The ready endpoint no longer identifies the exact serving Docker container.");
      try {
        await state.promote();
      } catch {
        const observed = await readDockerHistory(layout, request, engine.id).catch(() => undefined);
        if (observed !== undefined && sameHistory(settled, {
          ...observed, records: observed.records.filter((entry) => entry.root !== record.root),
        })) {
          throw dockerFailure("EVE_DEPLOY_PROMOTION_FAILED", "The Docker CURRENT pointer did not change; Eden did not promote the replacement.",
            previous === undefined
              ? "Inspect the exact Docker receipts; use destroy only if you want to discard this unpromoted target's volume."
              : "Fix the Docker CURRENT write under .eden/eve-deploy/providers/docker/ and rerun deploy. Do not restart the predecessor.");
        }
        if (observed?.current?.root !== record.root || observed.current.containerId !== containerId || observed.current.port !== port ||
          !sameHistory(settled, {
            ...observed, pointer: history.pointer, records: observed.records.filter((entry) => entry.root !== record.root),
          })) {
          promotionUncertain = true;
          throw dockerFailure("DEPLOY_INDETERMINATE", "Eden could not prove the outcome of the Docker CURRENT write; preserve its evidence.");
        }
      }
      promoted = {
        ...result,
        ok: true,
        deployment: {
          status: "deployed", origin,
          container: { id: containerId, name: intent.containerName },
          volume: { name: intent.volumeName, mount: intent.mount },
          network: { id: networkId, name: intent.networkName },
          imageId,
        },
        retainedImages,
      };
      onPromotion(promoted);
      await engine.mutate(["update", "--restart", "unless-stopped", containerId]);
      const serving = await inspectService(engine, record);
      if (serving?.running !== true || serving.port !== port || serving.restart !== "unless-stopped") {
        unproven("The promoted Docker service did not prove its running identity and restart policy.");
      }
      for (const predecessor of history.records.filter((entry) => !entry.destroyed)) {
        await removeDockerService(engine, predecessor);
        const retained = await retireDockerImage(engine, predecessor);
        if (retained !== undefined) retainedImages.push(retained);
      }
    } catch (error: unknown) {
      failure = dockerRunFailure(error);
      if (promoted === undefined && !promotionUncertain) {
        try {
          const observed = await readDockerHistory(layout, request, engine.id);
          const failed = observed.records.find((entry) => entry.root === record.root);
          if (failed === undefined || observed.current?.root === record.root) {
            unproven("Docker could not prove which generation owns CURRENT after apply failed.");
          }
          const safeAbort = ["EVE_DOCKER_SANDBOX_IN_USE", "EVE_DOCKER_SANDBOX_TEMPLATE"].includes(failure.code) ||
            (["EVE_DOCKER_POSTGRES_UNAVAILABLE", "EVE_DOCKER_DATABASE_SHARED"].includes(failure.code) && !postgresVerified) ||
            (failure.code === "EVE_DOCKER_PORT_UNAVAILABLE" && failed.containerId !== undefined) ||
            (failure.code === "EVE_DEPLOY_PROMOTION_FAILED" && previous !== undefined);
          // Removing an adopted volume with its records would orphan it; leave the generation for the next run.
          if (!safeAbort || adopted) {
            await stopDockerService(engine, failed);
          } else {
            const allowed = await proveInventory(engine, request, observed, reservation.id);
            await removeDockerService(engine, failed);
            if (failed.containerId !== undefined) allowed.delete(failed.containerId);
            await proveConsumers(engine, failed, new Set(allowed.keys()));
            if (previous === undefined) {
              if (intent.sandbox !== undefined) await removeSandbox(engine, intent.instance);
              if (failed.networkId !== undefined && await inspectNetwork(engine, failed, new Set())) {
                await engine.mutate(["network", "rm", failed.networkId]);
              }
              if (await inspectVolume(engine, failed)) await engine.mutate(["volume", "rm", intent.volumeName]);
              if (await inspectNetwork(engine, failed, new Set()) || await inspectVolume(engine, failed)) {
                unproven("Docker could not verify absence of the abandoned generation's private dependencies.");
              }
            }
            await proveInventory(engine, request, observed, reservation.id);
            await dockerEvidence(state, "aborted", { status: "not-promoted", instance: intent.instance });
          }
        } catch {
          failure = dockerFailure("DEPLOY_INDETERMINATE", "Apply failed and the exact failed generation could not be reconciled; the intent is retained.");
        }
      } else if (promoted !== undefined) {
        failure = dockerFailure("CLEANUP_UNVERIFIED", "The replacement was promoted, but its restart policy or predecessor cleanup is unverified.");
      }
    } finally {
      try {
        await reservation.release();
      } catch {
        failure = dockerFailure("CLEANUP_UNVERIFIED", "The exact Docker reservation could not be released; preserve its evidence and do not steal it.");
      }
    }
    if (promoted === undefined) throw failure ?? dockerFailure("EVE_DEPLOYMENT_FAILED", "Docker apply did not promote a replacement.");
    const warnings = [...promoted.warnings, ...dockerRetainedWarnings(retainedImages)];
    return { result: { ...promoted, warnings }, ...(failure === undefined ? {} : { failure }) };
  },

  async destroy(request, _options, checks, state, emit, fail) {
    const layout = dockerLayout(request);
    const engine = await selectDockerEngine(request.projectRoot);
    checks.push(check("DOCKER-DAEMON", "passed", "The selected Docker engine is a pinned local Linux daemon."));
    const history = await readDockerHistory(layout, request, engine.id);
    if (history.records.length === 0) {
      if ((await dockerPreparationProbeReferences(layout, request, engine.id)).length === 0) {
        return fail("EVE_DOCKER_OWNERSHIP_UNPROVEN", "No contained Docker target record proves ownership or prior destruction.");
      }
      emit({ command: "eden destroy", ok: true, target: "docker", environment: request.environment, name: request.name, checks, warnings: [], status: "absent", retainedImages: [] });
      return;
    }
    await proveInventory(engine, request, history);
    const live = history.records.filter((entry) => !entry.destroyed);
    const sandboxed = live.find((entry) => entry.intent.sandbox !== undefined);
    requireDockerDeleteData(history.records, request.deleteData);
    let removedSandbox: DockerSandboxRemoval | undefined;
    const retainedImages: DockerRetainedImage[] = [];
    const emitResult = (status: "destroyed" | "absent" | "indeterminate") => emit({
      command: "eden destroy", ok: status !== "indeterminate", target: "docker", environment: request.environment,
      name: request.name, checks, warnings: dockerRetainedWarnings(retainedImages), status, retainedImages,
      ...(removedSandbox === undefined ? {} : { removedSandbox }),
    });
    checks.push(check("DOCKER-OWNERSHIP", "passed", "The recorded Docker IDs and exact local membership were verified before destroy."));
    if (live.length === 0 && history.pointer === undefined) {
      for (const record of history.records) {
        const retained = await retireDockerImage(engine, record, false);
        if (retained !== undefined) retainedImages.push(retained);
      }
      emitResult("absent");
      return;
    }
    const resource = live.find((entry) => entry.volumeCreated && entry.networkId !== undefined) ??
      live.find((entry) => entry.volumeCreated) ?? live[0] ?? history.current;
    if (resource === undefined) return fail("EVE_DOCKER_OWNERSHIP_UNPROVEN", "No exact Docker resource intent is available for destroy.");
    let anchor: string | undefined;
    for (const { intent } of [history.current ?? resource, ...history.records].filter((entry) => entry.intent.instance === resource.intent.instance)) {
      const observed = await engine.inspect<[string, Record<string, string> | null]>(
        "image", intent.imageId, ["Id", "Config.Labels"],
      );
      if (observed?.[0] === intent.imageId && observed[1]?.["eden.eve.generation"] === intent.generationId) {
        anchor = intent.imageId;
        break;
      }
    }
    if (anchor === undefined) {
      return fail("EVE_DOCKER_OWNERSHIP_UNPROVEN", "No exact generation image is available to reserve the target for destroy.");
    }
    const mutation = nonce();
    const writer = await writeDockerMutationIntent(layout, "destroys", mutation, {
      schemaVersion: 1, target: "docker", status: "intent", operation: "destroy",
      engineId: engine.id, instance: resource.intent.instance, mutation,
      generations: live.map((entry) => entry.intent.generationId),
    });
    const reservation = await reserveDockerTarget(engine, resource.intent, mutation, anchor, writer);
    let failure: EveCliError | undefined;
    try {
      const exact = await readDockerHistory(layout, request, engine.id);
      if (!sameHistory(history, exact)) unproven("The Docker target changed before the destroy reservation was obtained.");
      await proveInventory(engine, request, exact, reservation.id);
      for (const record of live) await removeDockerService(engine, record);
      if (sandboxed !== undefined) removedSandbox = await removeSandbox(engine, sandboxed.intent.instance);
      await proveConsumers(engine, resource, new Set());
      if (resource.networkId !== undefined && await inspectNetwork(engine, resource, new Set())) {
        await engine.mutate(["network", "rm", resource.networkId]);
      }
      await proveConsumers(engine, resource, new Set());
      if (await inspectVolume(engine, resource)) {
        await engine.mutate(["volume", "rm", resource.intent.volumeName]);
      }
      const remaining = await proveInventory(engine, request, exact, reservation.id);
      if (remaining.size !== 0 || await inspectNetwork(engine, resource, new Set()) || await inspectVolume(engine, resource)) {
        throw dockerFailure("EVE_DESTROY_ABSENCE_UNPROVEN", "Docker did not prove exact absence after destroy.");
      }
      for (const record of live) {
        await dockerEvidence(dockerGenerationWriter(layout, record.root), "destroyed", {
          status: "destroyed", instance: record.intent.instance,
        });
      }
      if (await state.clear(history.pointer, history.current !== undefined) !== "ok") {
        throw dockerFailure("EVE_DESTROY_POINTER_UNCLEARED", "Docker resources are absent but the matching CURRENT could not be cleared.");
      }
    } catch (error: unknown) {
      failure = dockerRunFailure(error);
    } finally {
      try {
        await reservation.release();
      } catch {
        failure = dockerFailure("CLEANUP_UNVERIFIED", "The exact Docker destroy reservation could not be proved absent.");
      }
    }
    if (failure !== undefined) {
      emitResult("indeterminate");
      throw failure;
    }
    for (const record of live) {
      const kept = await retireDockerImage(engine, record);
      if (kept !== undefined) retainedImages.push(kept);
    }
    for (const record of history.records.filter((entry) => entry.destroyed)) {
      const kept = await retireDockerImage(engine, record, false);
      if (kept !== undefined) retainedImages.push(kept);
    }
    emitResult("destroyed");
  },
};

export function dockerRunFailure(error: unknown): EveCliError {
  if (error instanceof EveCliError) return error;
  if (error instanceof EveRuntimeConfigError) return dockerFailure(error.code, error.message, error.remediation);
  if (error instanceof EveDockerPostgresError) {
    return dockerFailure(error.code, error.message, error.remediation);
  }
  if (typeof error === "object" && error !== null && "code" in error && error.code === "SOURCE_RACE") {
    return dockerFailure("SOURCE_RACE", "The selected Eve source or runtime inputs changed after the candidate was built.",
      "Discard the stale candidate and retry after the source, lockfile and explicit environment file stop changing.");
  }
  return dockerFailure("EVE_DEPLOYMENT_FAILED", "The Docker transaction stopped without a verified outcome.");
}

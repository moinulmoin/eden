/**
 * The small-server engine's command layer: deploy (first or update), backup,
 * restore and remove. Not wired to the public CLI; slice C drives these
 * functions and the caller-facing CLI will be a thin wrapper later. Every
 * failure carries a stable code and remediation, every run shapes exactly one
 * result object, and secrets never enter argv, logs, or the image.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  buildEveCandidate,
  checkEveCandidateInputs,
  checkEveWorldPairing,
  DEFAULT_EVE_HOST_REQUIREMENTS,
  DEFAULT_EVE_NODE_IMAGE,
  EveCompiledAgentError,
  readCompiledAgent,
  readInstalledManifest,
  runtimeConfigExclusion,
} from "./eve-candidate.js";
import { check, safeText } from "./eve-checks.js";
import type { EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import {
  serverFailure,
  serverFailureCode,
  type EveServerConnector,
  type EveServerFailureCode,
} from "./eve-server-connection.js";
import {
  DOCKER_IMAGE_ID,
  selectDockerEngine,
} from "./eve-docker-engine.js";
import { EveDockerPostgresError, withEveDockerPostgresProbe } from "./eve-docker-postgres.js";
import {
  assertProbeAcceptable,
  EveServerLink,
  SERVER_ROOT,
  eveServerGenerationScript,
  eveServerRunResult,
  eveServerSiteEnv,
  listEveServerPairs,
  newestProvenEveServerPair,
  provenEveServerPairs,
  probeEveServer,
  readEveServerRecord,
  runEveServerOperation,
  stageEveServerImage,
  serverTargetIdentity,
  uploadEveServerFile,
  uploadEveServerScript,
  verifyEveServerRemoved,
  type EveServerOperation,
  type EveServerOpOutcome,
} from "./eve-server-engine.js";
import {
  createDockerEveProjectBuilder,
  eveDockerHostArgs,
  pinnedEveDockerEnvironment,
  revalidateEveProjectCandidateInputs,
} from "./eve-packaging.js";
import { verifyEveServerPublicEndpoint } from "./eve-server-public.js";
import {
  EveRuntimeConfigError,
  prepareEveRuntimeInjection,
  readEveRuntimeConfig,
  redactEveRuntimeOutput,
  type EveRuntimeConfig,
} from "./eve-runtime-config.js";
import { buildEveRuntimeImage, discardEveRuntimeImage, revalidateEveRuntimeCandidate } from "./eve-runtime-image.js";
import {
  acquireEveTargetLock,
  releaseEveTargetLock,
  type EveTargetStateLayout,
} from "./eve-target-state.js";
import { EveCliError, type EveCliEnvironment } from "./eve.js";

export interface EveServerCommandInput {
  readonly command: "deploy" | "backup" | "restore" | "remove";
  /** The caller's fresh-session factory; the engine reconnects through it. */
  readonly connect: EveServerConnector;
  readonly cwd: string;
  readonly projectRoot: string;
  readonly name: string;
  readonly environment: EveCliEnvironment;
  /** Deploy only: the opaque runtime env file. */
  readonly envFile?: string;
  /** Deploy only: the public HTTPS name; absent means <host>.sslip.io when the host is a public IPv4. */
  readonly domain?: string;
  /**
   * Deploy only, optional: a candidate already built, boot-proved and revalidated by the caller, with its exact
   * runtime image retained on the local engine and the validated runtime config alive. When it is present the
   * command performs no input checks and no local build — the caller owns that whole phase and its checks —
   * and the command owns the image's local discard and the config's disposal from here on.
   */
  readonly prebuilt?: {
    readonly generationId: string;
    readonly imageId: string;
    readonly runtimeConfig: EveRuntimeConfig;
    readonly generationRoot: string;
  };
  /** Restore only: the pair directory on the server; absent means the newest pair whose version served healthily. */
  readonly pair?: string;
  /** Test hook: a fixed generation id. */
  readonly generationId?: string;
}

export interface EveServerResult {
  readonly command: `server ${EveServerCommandInput["command"]}`;
  readonly target: "server";
  readonly ok: boolean;
  readonly environment: EveCliEnvironment;
  readonly name: string;
  readonly checks: readonly EvePreflightCheck[];
  readonly warnings: readonly EvePreflightWarning[];
  readonly deployment?: {
    readonly status: "deployed" | "updated";
    readonly origin: string;
    readonly imageId: string;
    readonly generationId: string;
  };
  readonly backup?: { readonly pair: string; readonly pairs: readonly string[] };
  readonly restore?: { readonly pair: string };
  readonly status?: "removed" | "absent";
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly remediation: string;
    readonly source: string;
  };
}

function serverLayout(projectRoot: string, environment: EveCliEnvironment, name: string): EveTargetStateLayout {
  const artifactRoot = join(projectRoot, ".eden");
  const deploymentRoot = join(artifactRoot, "eve-deploy", "providers", "server");
  const pointerKey = `${environment}-${name}`;
  const targetRoot = join(deploymentRoot, "targets", pointerKey);
  return {
    artifactRoot, deploymentRoot, targetRoot, pointerKey,
    lockRoot: join(deploymentRoot, "locks"),
    generationsRoot: join(targetRoot, "generations"),
  };
}

/**
 * The pending-operation record: the one launch whose outcome the laptop never
 * delivered. Written before the launch leaves the laptop and cleared the
 * moment its terminal result is read, so a crashed CLI can never replay a
 * finished operation — the retry settles it from the server's record instead.
 */
interface EveServerPendingOperation {
  readonly operation: EveServerOperation;
  readonly nonce: string;
  readonly args: readonly string[];
}

function pendingPath(layout: EveTargetStateLayout): string {
  return join(layout.targetRoot, "server-pending.json");
}

async function readPendingOperation(layout: EveTargetStateLayout): Promise<EveServerPendingOperation | undefined> {
  const text = await readFile(pendingPath(layout), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Partial<EveServerPendingOperation>;
    if (typeof parsed.operation === "string" && typeof parsed.nonce === "string" && parsed.nonce.length > 0) {
      return {
        operation: parsed.operation as EveServerOperation,
        nonce: parsed.nonce,
        args: Array.isArray(parsed.args) ? parsed.args.filter((arg): arg is string => typeof arg === "string") : [],
      };
    }
  } catch { /* a corrupt pending file settles as absent below */ }
  return undefined;
}

async function clearPendingOperation(layout: EveTargetStateLayout): Promise<void> {
  await rm(pendingPath(layout), { force: true }).catch(() => undefined);
}

function outcomeStatusOf(result: string): "ok" | "failed" | "blocked" {
  return result === "ok" ? "ok" : result.startsWith("blocked") ? "blocked" : "failed";
}

const RESULT_BY_STEP: Readonly<Record<string, EveServerFailureCode>> = {
  "failed-disable": "EVE_SERVER_UPDATE_FAILED",
  "failed-stop": "EVE_SERVER_UPDATE_FAILED",
  "failed-pair-resumed-old": "EVE_SERVER_BACKUP_FAILED",
  "failed-migrate": "EVE_SERVER_MIGRATION_FAILED",
  "failed-probe": "EVE_SERVER_PROBE_DB_FAILED",
  "failed-rename": "EVE_SERVER_UPDATE_FAILED",
  "failed-start": "EVE_SERVER_UPDATE_FAILED",
  "failed-health": "EVE_SERVER_HEALTH_FAILED",
  "failed-promote": "EVE_SERVER_UPDATE_FAILED",
  "failed-install": "EVE_SERVER_UPDATE_FAILED",
  "blocked-reconcile": "EVE_SERVER_INCONSISTENT",
  "blocked-interrupted-restore": "EVE_SERVER_BLOCKED_RESTORE",
};

function operationFailure(
  command: EveServerCommandInput["command"],
  outcome: { readonly result: string; readonly detail?: string | undefined },
): EveCliError {
  if (command === "restore") {
    return serverFailure("EVE_SERVER_RESTORE_FAILED",
      `The restore did not complete (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`);
  }
  if (command === "remove") {
    return serverFailure("EVE_SERVER_REMOVE_FAILED",
      `The removal did not complete (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`);
  }
  if (command === "backup") {
    return serverFailure("EVE_SERVER_BACKUP_FAILED",
      `The backup did not complete (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`);
  }
  const code = RESULT_BY_STEP[outcome.result] ?? "EVE_SERVER_UPDATE_FAILED";
  return serverFailure(code,
    `The update did not complete (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`);
}

/** Scan free text for a runtime secret with the runtime's own redaction rules.
 *  Typed counters, timestamps and statuses are never scanned: they are not free
 *  text, and a substring match there flags ordinary flags like FEATURE_ENABLED=1. */
function assertNoSecretLeak(runtimeConfig: EveRuntimeConfig | undefined, text: string | undefined, channel: string): void {
  if (runtimeConfig === undefined || text === undefined || text.length === 0) return;
  if (redactEveRuntimeOutput(text) !== text) {
    throw serverFailure("EVE_SERVER_SECRET_LEAK", `A runtime secret appeared in ${channel}.`);
  }
}

function publicIpv4(host: string): string | undefined {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/u.test(host)) return undefined;
  const parts = host.split(".").map(Number);
  if (parts.some((part) => part > 255)) return undefined;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))) return undefined;
  return host;
}

export async function runEveServerCommand(
  input: EveServerCommandInput,
): Promise<EveServerResult> {
  const checks: EvePreflightCheck[] = [];
  const warnings: EvePreflightWarning[] = [];
  let runtimeConfig: EveRuntimeConfig | undefined;
  const base = {
    command: `server ${input.command}` as const,
    target: "server" as const,
    environment: input.environment,
    name: input.name,
  };
  const finish = (error: EveCliError | undefined, extra: Partial<EveServerResult> = {}): EveServerResult => {
    runtimeConfig?.dispose();
    return {
      ...base,
      ok: error === undefined,
      checks,
      warnings,
      ...extra,
      ...(error === undefined ? {} : {
        error: {
          code: error.code,
          message: safeText(error.message),
          remediation: error.remediation,
          source: error.source ?? "server",
        },
      }),
    };
  };
  const layout = serverLayout(input.projectRoot, input.environment, input.name);
  const lockKey = layout.pointerKey;
  let lock: { readonly path: string; readonly serialized: string } | undefined;
  const link = new EveServerLink(input.connect);
  try {
    await mkdir(layout.generationsRoot, { recursive: true });
    await mkdir(layout.lockRoot, { recursive: true });
    const serializeLock = () => `${JSON.stringify({ pid: process.pid, command: input.command, target: "server", nonce: randomBytes(16).toString("hex") })}\n`;
    const busyError = () => serverFailure("EVE_SERVER_BUSY",
      `This project already has a server-target operation running locally. If it crashed, remove the stale lock file ${join(layout.lockRoot, `${lockKey}.lock`)} and retry the same command.`);
    try {
      lock = await acquireEveTargetLock(layout, lockKey, serializeLock, busyError);
    } catch (error: unknown) {
      // The lock is an exclusive-create file: a laptop crash leaves it behind
      // forever. Reclaim it only when the recorded pid is provably dead.
      if (!(error instanceof EveCliError) || error.code !== "EVE_SERVER_BUSY") throw error;
      const lockPath = join(layout.lockRoot, `${lockKey}.lock`);
      const contents = await readFile(lockPath, "utf8").catch(() => "");
      let pid = 0;
      try { pid = (JSON.parse(contents) as { pid?: unknown }).pid as number ?? 0; } catch { pid = 0; }
      let alive = false;
      if (typeof pid === "number" && pid > 0) {
        try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      }
      if (alive) throw error;
      await rm(lockPath, { force: true }).catch(() => undefined);
      lock = await acquireEveTargetLock(layout, lockKey, serializeLock, busyError);
    }

    const identity = serverTargetIdentity(input.projectRoot, input.name, input.environment);
    const probe = await probeEveServer(link);
    // "Deployed" vs "updated" is about what a user sees: a first deploy is one
    // where no image ever promoted, not merely one where no target file exists
    // (an interrupted first attempt already wrote the file).
    const firstDeploy = probe.target === undefined || probe.currentImage === undefined;

    // Every server operation is launched through here: the pending record is
    // written before the launch leaves the laptop and cleared only when its
    // terminal result was actually read.
    const runServerOpTracked = async (
      operation: EveServerOperation,
      opArgs: readonly string[],
    ): Promise<EveServerOpOutcome> => {
      const outcome = await runEveServerOperation(link, operation, opArgs, {
        onLaunching: async (nonce) => {
          await writeFile(pendingPath(layout), JSON.stringify({
            operation, nonce, args: opArgs,
          }) + "\n", "utf8").catch(() => undefined);
        },
      });
      await clearPendingOperation(layout);
      return outcome;
    };

    // The public name the server serves, read back from the server itself:
    // restores carry no domain of their own, and a later deploy may repeat one.
    const serverSiteHost = async (): Promise<string | undefined> => {
      const out = await link.ssh(
        `sed -n 's/^SITE_HOST=//p' ${SERVER_ROOT}/etc/site.env 2>/dev/null`,
        { timeoutMs: 15_000 },
      ).catch(() => undefined);
      const value = out?.stdout.trim() ?? "";
      return value === "" ? undefined : value;
    };

    // The public proof a "deployed" or "restored" report must carry: trusted
    // HTTPS on the chosen name against the server's own address, without
    // following redirects, with the certificate's bounded issuance window —
    // or plain HTTP when no name exists. A failure is honest and never
    // replays the finished operation.
    const verifyPublic = async (siteHost: string | undefined): Promise<void> => {
      const host = link.currentHost();
      if (host === undefined) return;
      const verified = await verifyEveServerPublicEndpoint(host, siteHost).catch((error: unknown) => ({
        ok: false, reason: error instanceof Error ? error.message.slice(0, 120) : "verification error",
      }));
      if (!verified.ok) {
        const address = siteHost === undefined ? `http://${host}` : `https://${siteHost}`;
        throw serverFailure("EVE_SERVER_PUBLIC_UNVERIFIED",
          `The operation completed, but ${address} did not prove out from the public internet (${verified.reason ?? "no answer"}).`);
      }
      checks.push(check("SERVER-PUBLIC", "passed", siteHost === undefined
        ? "The public plain-HTTP endpoint answers ready."
        : `Trusted HTTPS on ${siteHost} answers ready against the server's own address.`));
    };

    // Settle the one operation whose outcome a previous invocation never
    // delivered, before anything else: a retry must never re-run it. When its
    // nonce never reached the server at all, nothing is owed and the command
    // proceeds fresh.
    const settlePendingOperation = async (): Promise<{ outcome: EveServerOpOutcome; pending: EveServerPendingOperation } | undefined> => {
      const pending = await readPendingOperation(layout);
      if (pending === undefined) return undefined;
      const record = await readEveServerRecord(link).catch(() => undefined);
      if (record === undefined || !record.text.includes(`run-id=${pending.nonce}`)) {
        await clearPendingOperation(layout);
        return undefined;
      }
      const finished = eveServerRunResult(record.text, pending.nonce);
      if (finished !== undefined) {
        await clearPendingOperation(layout);
        return {
          outcome: {
            status: outcomeStatusOf(finished.result),
            result: finished.result,
            record: finished.record,
            ...(finished.record.get("failure-detail") !== undefined ? { detail: finished.record.get("failure-detail") } : {}),
          },
          pending,
        };
      }
      const outcome = await runEveServerOperation(link, pending.operation, pending.args, { attach: pending.nonce });
      await clearPendingOperation(layout);
      return { outcome, pending };
    };

    assertProbeAcceptable(probe, identity);
    checks.push(check("SERVER-HOST", "passed",
      `The server is a dedicated Ubuntu x86_64 host${probe.docker === "ready" ? " with Docker ready" : "; Docker will be installed"}.`));

    if (input.command !== "remove") {
      if (probe.target === undefined) {
        if (input.command !== "deploy") {
          throw serverFailure("EVE_SERVER_NOT_DEPLOYED", "This server has no deployed agent.");
        }
      }
      if (probe.phase === "restoring" && input.command !== "restore") {
        throw serverFailure("EVE_SERVER_BLOCKED_RESTORE", "An interrupted restore left the database state unknown.");
      }
    }

    const settled = await settlePendingOperation();

    if (input.command === "remove") {
      const existed = probe.recordExists || probe.caddyPresent;
      await uploadEveServerScript(link);
      const outcome = settled !== undefined && settled.pending.operation === "remove"
        ? settled.outcome
        : await runServerOpTracked("remove", []);
      if (outcome.status !== "ok") throw operationFailure("remove", outcome);
      const leftovers = await verifyEveServerRemoved(link);
      if (leftovers.length > 0) {
        throw serverFailure("EVE_SERVER_REMOVE_FAILED",
          `Resources remained after removal: ${leftovers.slice(0, 5).join(", ")}.`);
      }
      checks.push(check("SERVER-REMOVE", "passed", "Every Eden-owned container, volume, network, image and file is verified absent."));
      return finish(undefined, { status: existed ? "removed" : "absent" });
    }

    if (input.command === "backup" || input.command === "restore") {
      const args = input.command === "restore"
        ? [input.pair ?? await newestProvenEveServerPair(link) ?? ""]
        : [];
      if (input.command === "restore" && (args[0] ?? "") === "") {
        throw serverFailure("EVE_SERVER_RESTORE_FAILED",
          input.pair === undefined
            ? "There is no proven backup pair on the server: no backup was taken while a version served healthily with the database. Remove the agent or deploy again to establish one."
            : "There is no complete backup pair on the server to restore.");
      }
      await uploadEveServerScript(link);
      // A retry of the one operation this laptop never read the answer of is
      // settled from the server's record, never run twice: a completed restore
      // must not wipe the newer conversations a second time. The nonce match
      // is the same operation; a restore the user asks for anew still runs.
      const sameArgs = settled !== undefined &&
        JSON.stringify(settled.pending.args) === JSON.stringify(args);
      const outcome = settled !== undefined && settled.pending.operation === input.command && sameArgs
        ? settled.outcome
        : await runServerOpTracked(input.command, args);
      if (outcome.status !== "ok") {
        if (input.command === "restore") {
          // A failed restore leaves the user with the retry that works: the
          // newest proven pair older than the one that just failed, named in
          // full, since there is no listing operation a user could consult.
          const failed = args[0] ?? "";
          const older = (await provenEveServerPairs(link)).filter((pair) => pair < failed).at(-1);
          const remediation = older === undefined
            ? "No other proven backup pair remains on the server. Deploy again to bring the agent back; a partial restore is never trusted."
            : `Retry the restore command with the older proven pair ${older}: it brings the agent back without this pair. A partial restore is never trusted.`;
          throw serverFailure("EVE_SERVER_RESTORE_FAILED",
            `The restore of ${failed} did not complete (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`,
            remediation);
        }
        throw operationFailure(input.command, outcome);
      }
      const pairs = await listEveServerPairs(link);
      const pair = outcome.record.get("pair") ?? args[0] ?? "";
      if (input.command === "backup") {
        checks.push(check("SERVER-BACKUP", "passed", `A verified paired backup is complete on the server (${pairs.length} retained).`));
        return finish(undefined, { backup: { pair, pairs } });
      }
      await verifyPublic(await serverSiteHost());
      checks.push(check("SERVER-RESTORE", "passed", "The paired backup was restored and the agent is healthy again."));
      return finish(undefined, { restore: { pair } });
    }

    // deploy. A retry of the deploy this laptop never read the answer of is
    // settled from the server's record and reported, never run twice: the
    // build below is skipped entirely, so this check precedes every input
    // requirement of a fresh deploy.
    if (settled !== undefined && settled.pending.operation === "deploy") {
      const settledOutcome = settled.outcome;
      if (settledOutcome.status === "ok") {
        const settledGeneration = settledOutcome.record.get("generation") ?? "";
        const settledImage = settledOutcome.record.get("currentimage") ?? "";
        const settledDeployDomain = input.domain ?? await serverSiteHost();
        await verifyPublic(settledDeployDomain);
        checks.push(check("SERVER-DEPLOY", "passed",
          "The deploy this run was retrying had already completed on the server; its recorded outcome is reported instead of running again."));
        const host = link.currentHost() ?? "";
        return finish(undefined, {
          deployment: {
            status: firstDeploy ? "deployed" : "updated",
            origin: settledDeployDomain !== undefined ? `https://${settledDeployDomain}` : `http://${host}`,
            imageId: settledImage,
            generationId: settledGeneration,
          },
        });
      }
      throw operationFailure("deploy", settledOutcome);
    }

    if (input.prebuilt === undefined && input.envFile === undefined) {
      throw serverFailure("EVE_SERVER_PROBE_FAILED", "Deploy requires the runtime env file.");
    }
    const generationId = input.prebuilt?.generationId ?? input.generationId ?? `server-${randomUUID().replaceAll("-", "")}`;
    let localImageRetained = false;
    let imageId: string | undefined;
    let generationRoot = input.prebuilt?.generationRoot ?? layout.generationsRoot;
    const engine = await selectDockerEngine(input.projectRoot);
    if (input.prebuilt === undefined) {
      const request = {
        command: "deploy" as const,
        cwd: input.cwd,
        projectRoot: input.projectRoot,
        environment: input.environment,
        name: input.name,
        envFile: input.envFile as string,
      };
      const inputs = await checkEveCandidateInputs(request, {
        runtimeConfigLoader: (path: string, cwd: string) => readEveRuntimeConfig(path, { cwd }),
      });
      runtimeConfig = inputs.runtimeConfig;
      checks.push(...inputs.checks);
      warnings.push(...inputs.warnings);
      if (runtimeConfig === undefined) {
        throw serverFailure("EVE_SERVER_PROBE_FAILED", "The runtime env file did not validate.");
      }
      const hasOwnDatabase = runtimeConfig.withProtectedValues((values) => values.WORKFLOW_POSTGRES_URL !== undefined);
      if (hasOwnDatabase) {
        throw serverFailure("EVE_SERVER_EXTERNAL_DATABASE",
          "The env file defines WORKFLOW_POSTGRES_URL; the server target owns its included Postgres.");
      }

      checks.push(check("SERVER-BUILD-ENGINE", "passed", "The pinned local Docker engine is available for the image build."));
      const preparationWriter = {
        writeEvidence: () => Promise.resolve(),
        promote: () => Promise.resolve(""),
      };
      const probeEvidence = { engineId: engine.id, nonce: generationId.slice("server-".length).replaceAll("-", "").slice(0, 32), writer: preparationWriter };
      const prepared = await buildEveCandidate(request, {
        generationId,
        builder: createDockerEveProjectBuilder({
          nodeImage: DEFAULT_EVE_NODE_IMAGE,
          scope: { socket: engine.socket, engineId: engine.id, assertPinned: engine.assertPinned, writer: preparationWriter },
        }),
      }, layout.generationsRoot, runtimeConfig, checks);
      const built = prepared.packaging.candidate;
      await prepared.discardPackagingImage();
      if (built === null || !prepared.packaging.deployable) {
        throw serverFailure("EVE_BUILD_FAILED", "The immutable Eve candidate could not be built.");
      }
      let compiled;
      try {
        compiled = await readCompiledAgent(built);
      } catch (error) {
        if (!(error instanceof EveCompiledAgentError)) throw error;
        throw serverFailure("EVE_SERVER_PROBE_FAILED", error.message, error.remediation);
      }
      const pairing = await checkEveWorldPairing(built, compiled.world);
      const worldVersion = (await readInstalledManifest(built.snapshotRoot, "@workflow/world-postgres"))?.version;
      if (compiled.world !== "@workflow/world-postgres" || pairing?.status !== "passed" || typeof worldVersion !== "string") {
        throw serverFailure("EVE_SERVER_PROBE_FAILED",
          "The compiled project does not prove an Eve-compatible Postgres World; the server target requires @workflow/world-postgres.");
      }
      checks.push(check("SERVER-WORLD", "passed", "The compiled Postgres World pairs with the installed Eve build."));

      const injection = await prepareEveRuntimeInjection(runtimeConfig, { mode: "preflight" });
      generationRoot = built.generationRoot;
      try {
        await withEveDockerPostgresProbe(engine.socket, input.projectRoot, probeEvidence, async (probeEnv) => {
          await engine.assertPinned();
          const tested = await buildEveRuntimeImage({
            candidate: built,
            nodeImage: prepared.nodeImage,
            hostRequirements: DEFAULT_EVE_HOST_REQUIREMENTS,
            target: "docker",
            dockerHost: engine.socket,
            assertPinned: engine.assertPinned,
            bootNetwork: probeEnv.network,
            bootPostgresUrl: probeEnv.postgresUrl,
            bootProbeEvidence: probeEvidence,
            runtimeInjection: injection,
            workflowWorld: "@workflow/world-postgres",
            publicOrigin: "http://127.0.0.1:8080",
            retainImage: true,
          });
          checks.push(...tested.checks.map((item) => check(
            item.id, item.status === "pass" ? "passed" : "failed", item.reason, item.remediation ?? undefined,
          )));
          const testedId = tested.image?.imageId;
          if (testedId !== undefined && DOCKER_IMAGE_ID.test(testedId) && tested.cleanup.imageRetained) {
            imageId = testedId;
            localImageRetained = true;
          }
          if (!tested.deployable || !tested.cleanup.verified || tested.cleanup.imageIdentity !== "exact" ||
            !tested.cleanup.bootContainerRemoved || imageId === undefined) {
            throw serverFailure("EVE_BUILD_FAILED",
              "The disposable runtime boot did not prove boot, exact image identity, health and cleanup.");
          }
        });
      } catch (error: unknown) {
        if (error instanceof EveDockerPostgresError) {
          throw serverFailure(error.code === "WORLD_MIGRATION_FAILED" ? "EVE_BUILD_FAILED" as EveServerFailureCode : "EVE_SERVER_PROBE_FAILED",
            error.message, error.remediation);
        }
        throw error;
      }
      if (imageId === undefined) {
        throw serverFailure("EVE_BUILD_FAILED", "The runtime image did not prove an exact identity.");
      }
      try {
        await revalidateEveRuntimeCandidate(built);
        await revalidateEveProjectCandidateInputs(built, runtimeConfigExclusion(runtimeConfig));
        await runtimeConfig.revalidate();
      } catch (error: unknown) {
        if (localImageRetained && imageId !== undefined) {
          await discardEveRuntimeImage({
            imageId, generationId, generationRoot,
            dockerHost: engine.socket, assertPinned: engine.assertPinned,
          }).catch(() => false);
          localImageRetained = false;
        }
        throw error;
      }
    } else {
      // The caller owns the whole build phase: the candidate is built, boot-proved and revalidated, the exact
      // image is retained on this engine, and the validated runtime config arrives alive. Ownership of both
      // passes here: the image's local discard in the finally below, the config's disposal in finish().
      runtimeConfig = input.prebuilt.runtimeConfig;
      imageId = input.prebuilt.imageId;
      localImageRetained = true;
      await runtimeConfig.revalidate();
      checks.push(check("SERVER-BUILD-ENGINE", "passed", "The pinned local Docker engine is available for the image transfer."));
    }
    const builtImageId = imageId as string;
    try {

      // The image exists; the transfer needs its uncompressed size plus headroom.
      const inspected = await engine.read(["image", "inspect", "--format", "{{.Size}}", builtImageId]).catch(() => "");
      const sizeBytes = Number(inspected.trim()) || 0;
      const neededKb = Math.ceil(sizeBytes / 1024) + 400 * 1024;
      if (probe.diskFreeKb > 0 && probe.diskFreeKb < neededKb) {
        throw serverFailure("EVE_SERVER_LOW_DISK",
          `The server has ${Math.floor(probe.diskFreeKb / 1024)} MB free; the image needs about ${Math.ceil(neededKb / 1024)} MB including working space.`);
      }

      const generationScript = runtimeConfig.withProtectedValues((values) =>
        eveServerGenerationScript(generationId, builtImageId, values));
      const connectedHost = link.currentHost();
      const publicHost = connectedHost === undefined ? undefined : publicIpv4(connectedHost);
      const siteHost = input.domain ?? (publicHost === undefined ? undefined : `${publicHost}.sslip.io`);
      const siteEnv = eveServerSiteEnv(input.domain, input.domain === undefined ? (publicHost === undefined ? undefined : `${publicHost}.sslip.io`) : undefined);
      if (input.domain === undefined && publicHost === undefined) {
        warnings.push({
          id: "EVE_SERVER_HTTP_ONLY",
          message: "The server has no public IPv4 and no domain was given; it serves plain HTTP on port 80 only.",
          remediation: "Deploy with a domain for trusted HTTPS, or use a server with a public IPv4.",
        });
      }

      await uploadEveServerScript(link);
      await uploadEveServerFile(link, "etc/site.env", siteEnv, "600");
      await uploadEveServerFile(link, "etc/target.env",
        `project=${identity.project}\nname=${identity.name}\nenvironment=${identity.environment}\n`, "600");
      await uploadEveServerFile(link, `gen/eve-gen-${generationId}.sh`, generationScript, "600");
      // A forward-finish reconcile starts the interrupted generation from its
      // own secrets file. Nothing else ever recreates that file, so the deploy
      // re-uploads it for the generation the record names: same image, current
      // secrets (rotation is still applied). This also self-heals a file lost
      // to any earlier pruning mistake instead of wedging the server.
      const record = await readEveServerRecord(link).catch(() => undefined);
      const recordedGeneration = record?.map.get("generation");
      const recordedImage = record?.map.get("new") ?? record?.map.get("currentimage");
      if (recordedGeneration !== undefined && recordedGeneration !== "" &&
        recordedImage !== undefined && recordedImage !== "" &&
        recordedGeneration !== generationId) {
        const recordedScript = runtimeConfig.withProtectedValues((values) =>
          eveServerGenerationScript(recordedGeneration, recordedImage, values));
        await uploadEveServerFile(link, `gen/eve-gen-${recordedGeneration}.sh`, recordedScript, "600");
      }
      checks.push(check("SERVER-SECRETS", "passed", "Runtime secrets reached the server only inside a root-only generation file over ssh stdin."));

      // Prerequisites (Docker itself included) install as their own detached
      // operation: the transfer needs a running daemon, and a lost reply here
      // is settled by the record like every other operation.
      const preparedServer = await runServerOpTracked("prepare", []);
      if (preparedServer.status !== "ok") throw operationFailure("deploy", preparedServer);
      checks.push(check("SERVER-PREREQUISITES", "passed",
        "Docker, the Eden network, volumes, Postgres and Caddy are proven on the server before the transfer starts."));

      await stageEveServerImage(link, builtImageId, pinnedEveDockerEnvironment(), eveDockerHostArgs(engine.socket));
      checks.push(check("SERVER-STAGE", "passed", "The exact image id is loaded on the server; the old version kept serving during the transfer."));

      const outcome = await runServerOpTracked("deploy", [generationId, builtImageId]);
      assertNoSecretLeak(runtimeConfig, outcome.record.get("failure-detail"), "the server's operation record");
      if (outcome.status !== "ok") throw operationFailure("deploy", outcome);
      const recordImage = outcome.record.get("currentimage");
      if (recordImage !== builtImageId) {
        throw serverFailure("EVE_SERVER_INCONSISTENT",
          "The server's record does not name the deployed image after the update.");
      }
      await verifyPublic(siteHost);
      const host = link.currentHost() ?? connectedHost ?? "";
      const origin = siteHost !== undefined ? `https://${siteHost}` : `http://${host}`;
      checks.push(check("SERVER-DEPLOY", "passed",
        `The update ran as one detached server script through intent, migration, health and promotion; the server record names the deployed image.`));
      return finish(undefined, {
        deployment: {
          status: firstDeploy ? "deployed" : "updated",
          origin,
          imageId: builtImageId,
          generationId,
        },
      });
    } finally {
      if (localImageRetained) {
        await discardEveRuntimeImage({
          imageId: builtImageId, generationId, generationRoot,
          dockerHost: engine.socket, assertPinned: engine.assertPinned,
        }).catch(() => false);
      }
    }
  } catch (failure: unknown) {
    return finish(serverCommandFailure(failure));
  } finally {
    await link.close();
    if (lock !== undefined) {
      await releaseEveTargetLock(lock).catch(() => false);
    }
  }
}

function serverCommandFailure(error: unknown): EveCliError {
  if (error instanceof EveCliError) return error;
  if (error instanceof EveRuntimeConfigError) {
    return serverFailure(
      serverFailureCode(error.code) ? error.code as EveServerFailureCode : "EVE_SERVER_PROBE_FAILED",
      error.message, error.remediation);
  }
  if (error instanceof EveDockerPostgresError) {
    return serverFailure("EVE_SERVER_PROBE_FAILED", error.message, error.remediation);
  }
  return serverFailure("EVE_SERVER_UPDATE_FAILED",
    `The server operation stopped without a verified outcome: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}.`);
}


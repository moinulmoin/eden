/**
 * The small-server engine's command layer: deploy (first or update), backup
 * and restore. Not wired to the public CLI; slice C drives these
 * functions and the caller-facing CLI will be a thin wrapper later. Every
 * failure carries a stable code and remediation, every run shapes exactly one
 * result object, and secrets never enter argv, logs, or the image.
 */

import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { eveVersionChangeWarning } from "./eve-candidate.js";
import { check, safeText } from "./eve-checks.js";
import type { EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import {
  serverFailure,
  serverFailureCode,
  type EveServerConnector,
  type EveServerFailureCode,
} from "./eve-server-connection.js";
import type { DockerEngine } from "./eve-docker-engine.js";
import {
  assertProbeAcceptable,
  EveServerLink,
  SERVER_ROOT,
  eveServerGenerationScript,
  eveServerSiteEnv,
  shellQuote,
  listEveServerPairs,
  newestProvenEveServerPair,
  probeEveServer,
  readEveServerRecord,
  runEveServerOperation,
  stageEveServerImage,
  serverTargetIdentity,
  uploadEveServerFile,
  uploadEveServerScript,
  type EveServerOperation,
  type EveServerOpOutcome,
} from "./eve-server-engine.js";
import { eveDockerHostArgs, pinnedEveDockerEnvironment } from "./eve-packaging.js";
import { verifyEveServerPublicEndpoint, type EveServerPublicEndpointResult } from "./eve-server-public.js";
import { EveRuntimeConfigError, type EveRuntimeConfig } from "./eve-runtime-config.js";
import {
  acquireEveTargetLock,
  releaseEveTargetLock,
  type EveTargetStateLayout,
} from "./eve-target-state.js";
import { EveCliError, type EveCliEnvironment } from "./eve.js";

/**
 * A candidate the caller built, boot-proved and revalidated, with its exact image retained on the engine the
 * caller selected. The caller keeps ownership: it discards the local image and disposes the config afterwards.
 */
export interface EveServerPrebuilt {
  readonly generationId: string;
  readonly imageId: string;
  readonly runtimeConfig: EveRuntimeConfig;
  readonly engine: DockerEngine;
  readonly eveVersion: string;
}

export type EveServerCommandInput = {
  /** The caller's fresh-session factory; the engine reconnects through it. */
  readonly connect: EveServerConnector;
  readonly projectRoot: string;
  readonly name: string;
  readonly environment: EveCliEnvironment;
  /** Deploy only: the public HTTPS name; absent means <host>.sslip.io when the host is a public IPv4. */
  readonly domain?: string;
  /** Restore only: the pair directory on the server; absent means the newest pair whose version served healthily. */
  readonly pair?: string;
  /** Restore only: run the restore even when this exact pair was the last operation completed — everything since is discarded. */
  readonly again?: boolean;
} & (
  | {
    readonly command: "deploy";
    readonly prebuilt: EveServerPrebuilt;
    /** Called before anything on the server changes. */
    readonly onWarning?: (warning: EvePreflightWarning) => void;
  }
  | { readonly command: "backup" | "restore"; readonly prebuilt?: undefined }
);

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

// Every deploy records its project folder in a generation's input manifest. The server's project is this one, moved,
// only when such a folder matches the server's hash and no .eden is left there; a copy leaves the original in place.
async function projectMovedHere(generationsRoot: string, serverProject: string): Promise<boolean> {
  for (const generation of await readdir(generationsRoot).catch(() => [])) {
    const root = await readFile(join(generationsRoot, generation, "input-manifest.json"), "utf8")
      .then((text) => (JSON.parse(text) as { canonicalRoot?: unknown }).canonicalRoot).catch(() => undefined);
    if (typeof root !== "string" || serverTargetIdentity(root, "", "").project !== serverProject) continue;
    return lstat(join(root, ".eden")).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  }
  return false;
}

const RESULT_BY_STEP: Readonly<Record<string, EveServerFailureCode>> = {
  "failed-disable": "EVE_SERVER_UPDATE_FAILED",
  "failed-stop": "EVE_SERVER_UPDATE_FAILED",
  "failed-pair-resumed-old": "EVE_SERVER_BACKUP_FAILED",
  "failed-pair-old-not-answering": "EVE_SERVER_UPDATE_FAILED",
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
  if (command === "backup") {
    return serverFailure("EVE_SERVER_BACKUP_FAILED",
      `The backup did not complete (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`);
  }
  const code = RESULT_BY_STEP[outcome.result] ?? "EVE_SERVER_UPDATE_FAILED";
  return serverFailure(code,
    `The update did not complete (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`);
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
  const base = {
    command: `server ${input.command}` as const,
    target: "server" as const,
    environment: input.environment,
    name: input.name,
  };
  const finish = (error: EveCliError | undefined, extra: Partial<EveServerResult> = {}): EveServerResult => {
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
    // The server's own address, captured while the session is alive: public
    // verification never depends on ssh staying up after the operation.
    const probeHost = link.currentHost();
    // "Deployed" vs "updated" is about what a user sees: a first deploy is one
    // where no image ever promoted, not merely one where no target file exists
    // (an interrupted first attempt already wrote the file).
    const firstDeploy = probe.target === undefined || probe.currentImage === undefined;

    // Every server operation is launched through here. There is no laptop-side
    // pending state: the server's own record is the only truth. A retry is a
    // fresh launch — safe for deploy and backup by construction, and guarded
    // for restore by the same-pair refusal the server enforces under its lock.
    const runServerOpTracked = async (
      operation: EveServerOperation,
      opArgs: readonly string[],
    ): Promise<EveServerOpOutcome> => {
      const outcome = await runEveServerOperation(link, operation, opArgs);
      if (outcome.result === "busy") {
        throw serverFailure("EVE_SERVER_BUSY",
          `Another operation is still running on the server. Wait for it to finish, then run the same command again.`);
      }
      return outcome;
    };

    // The public name the server serves, read back from the server itself:
    // restores carry no domain of their own, and a later deploy may repeat one.
    // Three distinct answers: a name (trusted HTTPS), an explicitly empty
    // SITE_HOST line (plain HTTP by design), or an unreadable file — which is
    // unverified, never silently downgraded to HTTP.
    const serverSiteHost = async (): Promise<{ host: string | undefined } | undefined> => {
      const out = await link.ssh(
        `cat ${SERVER_ROOT}/etc/site.env 2>/dev/null; echo __rc_$?`,
        { timeoutMs: 15_000 },
      ).catch(() => undefined);
      if (out === undefined || out.code !== 0 || !out.stdout.includes("__rc_0")) return undefined;
      const line = out.stdout.split("\n").find((l) => l.startsWith("SITE_HOST="));
      if (line === undefined) return undefined;
      const value = line.slice("SITE_HOST=".length).trim();
      return { host: value === "" ? undefined : value };
    };

    // Caddy waits minutes between certificate attempts; a restart asks again at once. A name it already
    // holds a certificate for is never restarted. Only Caddy restarts, so the agent keeps running.
    const restartCaddyWithoutCertificate = async (siteHost: string): Promise<void> => {
      // One command: a resent one looks again before it restarts.
      const file = shellQuote(`${siteHost.toLowerCase()}.crt`);
      await link.ssh(
        `docker exec eden-caddy find /data/caddy/certificates -name ${file} | grep -q . || docker restart eden-caddy`,
        { timeoutMs: 60_000 },
      ).catch(() => undefined); // the check that follows reports what the public address answers
    };

    // Caddy's own last word on why it has no certificate, without URLs and short enough to read.
    const caddyCertificateReason = async (siteHost: string): Promise<string | undefined> => {
      try {
        const out = await link.ssh(
          `docker logs eden-caddy 2>&1 | grep -E '"msg":"(will retry|job failed)"' | grep -F ${shellQuote(`[${siteHost.toLowerCase()}] Obtain`)} | tail -1`,
          { timeoutMs: 15_000 },
        );
        const error = String((JSON.parse(out.stdout) as { error: unknown }).error);
        return error.slice(Math.max(0, error.search(/HTTP \d{3} /)))
          .replace(/\[[^\]]*\] (?:Obtain: )?| \(ca=[^)]*\)|:? see https?:\/\/\S+|Fetching https?:\/\/\S+ |urn:ietf:params:acme:error:/g, "")
          .slice(0, 240);
      } catch {
        return undefined;
      }
    };

    // The public proof a "deployed" or "restored" report must carry: trusted
    // HTTPS on the chosen name against the server's own address, without
    // following redirects, with the certificate's bounded issuance window —
    // or plain HTTP when no name exists. A failure is honest and never
    // replays the finished operation.
    const verifyPublic = async (siteHost: string | undefined): Promise<void> => {
      // Fail closed: a verification input that cannot be read is unverified,
      // never success. The operation itself is finished and must not be
      // repeated — the failure says what to check and what to open.
      const host = link.currentHost() ?? probeHost;
      const address = siteHost === undefined ? `http://${host ?? "the server"}` : `https://${siteHost}`;
      const unverifiable = (reason: string): never => {
        throw serverFailure("EVE_SERVER_PUBLIC_UNVERIFIED",
          `The operation is done and must not be repeated, but ${address} could not be verified (${reason}). Check that DNS resolves the name to the server, that ports 80 and 443 are open to it, and open ${address} yourself.`);
      };
      if (host === undefined) unverifiable("the server's own address could not be read");
      const verified: EveServerPublicEndpointResult = await verifyEveServerPublicEndpoint(host as string, siteHost, {
        onNoCertificate: () => restartCaddyWithoutCertificate(siteHost as string),
      }).catch((error: unknown) => ({
        ok: false, reason: error instanceof Error ? error.message.slice(0, 120) : "verification error",
      }));
      if (!verified.ok && verified.noCertificate === true) {
        const why = await caddyCertificateReason(siteHost as string);
        const sharedLimit = why !== undefined && why.includes("rateLimited") && why.includes('"sslip.io"');
        throw serverFailure("EVE_SERVER_PUBLIC_UNVERIFIED",
          `The operation is done and must not be repeated, but ${address} has no certificate yet.${why === undefined ? "" : ` Caddy's last reason: ${why}`}`,
          `Caddy on the server keeps asking for the certificate by itself. Open ${address} again in some minutes.${sharedLimit
            ? " Let's Encrypt's shared limit for sslip.io is used up: your next deploy can use --domain with a name of your own."
            : ""}`);
      }
      if (!verified.ok) unverifiable(verified.reason ?? "no answer");
      checks.push(check("SERVER-PUBLIC", "passed", siteHost === undefined
        ? "The public plain-HTTP endpoint answers ready."
        : `Trusted HTTPS on ${siteHost} answers ready against the server's own address.`));
    };

    const moved = probe.target !== undefined && probe.target.project !== identity.project &&
      await projectMovedHere(layout.generationsRoot, probe.target.project);
    assertProbeAcceptable(probe, moved ? { ...identity, project: probe.target!.project } : identity);
    checks.push(check("SERVER-HOST", "passed",
      `The server is a dedicated Ubuntu x86_64 host${probe.docker === "ready" ? " with Docker ready" : "; Docker will be installed"}.`));

    if (probe.target === undefined && input.command !== "deploy") {
      throw serverFailure("EVE_SERVER_NOT_DEPLOYED", "This server has no deployed agent.");
    }
    if (probe.phase === "restoring" && input.command !== "restore") {
      throw serverFailure("EVE_SERVER_BLOCKED_RESTORE", "An interrupted restore left the database state unknown.");
    }

    if (input.command === "backup" || input.command === "restore") {
      // A pair is only ever one of the server's own listed pairs, spelled
      // exactly: the same directory written another way — a trailing slash,
      // a doubled separator — must never slip past the refusal comparisons.
      if (input.command === "restore" && input.pair !== undefined) {
        const listed = await listEveServerPairs(link);
        if (!listed.includes(input.pair)) {
          const held = listed.length === 0
            ? "The server holds no complete backup pairs. Run eden backup first, then rerun the same command."
            : `The server holds these complete pairs: ${listed.join(", ")}. Pass one exactly with --pair, or omit --pair for the newest pair whose version served healthily.`;
          throw serverFailure("EVE_SERVER_RESTORE_FAILED",
            `The pair ${input.pair} is not one of the server's complete backup pairs.`,
            held);
        }
      }
      const args = input.command === "restore"
        ? [input.pair ?? await newestProvenEveServerPair(link) ?? ""]
        : [];
      if (input.command === "restore" && (args[0] ?? "") === "") {
        throw serverFailure("EVE_SERVER_RESTORE_FAILED",
          input.pair === undefined
            ? "There is no proven backup pair on the server: no backup was taken while a version served healthily with the database. Deploy again to establish one."
            : "There is no complete backup pair on the server to restore.");
      }
      await uploadEveServerScript(link);
      // Only a repeated restore destroys something. The durable fence key in
      // the server's own state — written after the data was extracted and
      // before the agent started — is the truth: while it names this exact
      // pair, the same restore is refused unless the user passed --again.
      // The server re-checks the same fence under its lock before the wipe.
      if (input.command === "restore" && input.again !== true) {
        const record = await readEveServerRecord(link);
        if (record === undefined) {
          throw serverFailure("EVE_SERVER_RESTORE_FAILED",
            "The server's state cannot be read; nothing is wiped against an unreadable record.",
            "Check the server connection and rerun the same restore command.");
        }
        if ((record.map.get("lastrestore") ?? "") !== "" && (record.map.get("lastrestore") ?? "") === args[0]) {
          throw serverFailure("EVE_SERVER_ALREADY_RESTORED",
            `The pair ${args[0]} is already restored: running it again discards everything since. If the data is restored but the agent does not answer, add --again. Add --again to restore the same pair again anyway.`);
        }
      }
      const restoreArgs = input.command === "restore" && input.again === true ? [...args, "--again"] : args;
      const outcome = await runServerOpTracked(input.command, restoreArgs);
      if (outcome.status !== "ok") {
        if (input.command === "backup") {
          // Once the pair is written the record names it even in failure:
          // the honest report is that the backup itself is complete and it
          // is the agent that is not answering — never the other way round.
          const failedPair = outcome.record.get("pair") ?? "";
          const pairComplete = failedPair !== "" &&
            (outcome.result === "failed-backup-health" || outcome.result === "failed-backup-restart" ||
              outcome.result === "failed-backup-promote");
          if (pairComplete) {
            throw serverFailure("EVE_SERVER_BACKUP_FAILED",
              `The backup pair ${failedPair} is complete and verified on the server, but the agent is not answering (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`,
              `Run eden restore with --pair ${failedPair}: it recreates the agent from that exact pair and waits for health before it reports done. If the pair's own data is the cause, restore the newest older pair the same way, or run eden deploy again.`);
          }
          if (outcome.result === "failed-pair-old-not-answering") {
            throw serverFailure("EVE_SERVER_BACKUP_FAILED",
              "The backup pair step did not complete, and the agent is not answering either; no complete pair was written by this run.",
              "Run the same backup command again: the pair step runs while the agent is stopped and does not need it to answer. If the pair completes but the agent still does not answer, that failure names the pair to restore.");
          }
        }
        if (input.command === "restore") {
          const failed = args[0] ?? "";
          // The server's own refusal under its lock — raced past the laptop's
          // pre-check — is the same refusal, not a restore failure.
          if (outcome.result === "refused-already-restored") {
            throw serverFailure("EVE_SERVER_ALREADY_RESTORED",
              `The pair ${failed} is already restored: running it again discards everything since. If the data is restored but the agent does not answer, add --again. Add --again to restore the same pair again anyway.`);
          }
          if (outcome.result === "blocked-interrupted-restore") {
            throw serverFailure("EVE_SERVER_RESTORE_FAILED",
              `The restore of ${failed} was interrupted after the wipe began (${outcome.result}); the server may be inconsistent until it completes.`,
              `Run the same restore command again: the same pair is re-verified before anything is wiped. If the server answers that the pair is already restored, add --again: the interruption was recorded after the data was extracted, and --again is how it completes.`);
          }
          // Anything past the wipe leaves no working database behind: the one
          // recovery is to finish the same restore, and the server accepts it.
          const pastWipe = (outcome.record.get("phase") ?? "") === "restoring";
          if (pastWipe) {
            throw serverFailure("EVE_SERVER_RESTORE_FAILED",
              `The restore of ${failed} failed after the data was already wiped (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}).`,
              "Run the same restore command again: it completes the recovery. If the server answers that the pair is already restored, add --again.");
          }
          throw serverFailure("EVE_SERVER_RESTORE_FAILED",
            `The restore of ${failed} did not complete (${outcome.result}${outcome.detail === undefined ? "" : `: ${outcome.detail}`}). Nothing was wiped.`,
            "Fix the cause named in the failure, then rerun the same restore command.");
        }
        throw operationFailure(input.command, outcome);
      }
      const pair = outcome.record.get("pair") ?? args[0] ?? "";
      if (input.command === "backup") {
        const pairs = await listEveServerPairs(link);
        checks.push(check("SERVER-BACKUP", "passed", `A verified paired backup is complete on the server (${pairs.length} retained).`));
        return finish(undefined, { backup: { pair, pairs } });
      }
      const restoreSite = await serverSiteHost();
      if (restoreSite === undefined) {
        throw serverFailure("EVE_SERVER_PUBLIC_UNVERIFIED",
          "The operation is done and must not be repeated, but the site name on the server could not be read, so the public endpoint is unverified. Check that ports 80 and 443 are open to the server and open its address yourself.");
      }
      await verifyPublic(restoreSite.host);
      checks.push(check("SERVER-RESTORE", "passed", "The paired backup was restored and the agent is healthy again."));
      return finish(undefined, { restore: { pair } });
    }

    const { generationId, imageId: builtImageId, runtimeConfig, engine, eveVersion } = input.prebuilt as EveServerPrebuilt;
    await runtimeConfig.revalidate();
    if (probe.currentImage !== undefined) {
      // Read from the agent container's own image: it is what serves, also after a restore. Best effort.
      const served = await link.ssh(
        `docker run --rm --network none --entrypoint node "$(docker inspect --format '{{.Image}}' eden-eve)" -p "require('/workspace/node_modules/eve/package.json').version"`,
        { timeoutMs: 60_000 },
      ).catch(() => undefined);
      const warning = eveVersionChangeWarning(
        served?.code === 0 ? /^\d+\.\d+\.\S+$/u.exec(served.stdout.trim())?.[0] : undefined,
        eveVersion);
      if (warning !== undefined) {
        warnings.push(warning);
        if (input.command === "deploy") input.onWarning?.(warning);
      }
    }
    checks.push(check("SERVER-BUILD-ENGINE", "passed", "The pinned local Docker engine is available for the image transfer."));
    // The tag is the one reference that resolves in both Docker image stores:
    // the classic store keys images by the config digest, the containerd store
    // by the manifest digest, and neither digest resolves on the other. The
    // tag travels inside the saved archive, so everything server-side — run,
    // record, pair, prune — uses it verbatim.
    const imageTag = `eden-runtime:${generationId}`;
    await engine.mutate(["tag", builtImageId, imageTag], undefined);
    try {

      // The image exists; the transfer needs its uncompressed size plus headroom.
      const inspected = await engine.read(["image", "inspect", "--format", "{{.Size}}", builtImageId]).catch(() => "");
      const sizeBytes = Number(inspected.trim()) || 0;
      const neededKb = Math.ceil(sizeBytes / 1024) + 400 * 1024;
      if (probe.diskFreeKb > 0 && probe.diskFreeKb < neededKb) {
        throw serverFailure("EVE_SERVER_LOW_DISK",
          `The server has ${Math.floor(probe.diskFreeKb / 1024)} MB free; the image needs about ${Math.ceil(neededKb / 1024)} MB including working space.`);
      }

      // The image reference everywhere on the server is the generation tag:
      // resolvable in both Docker image stores, unlike the store-dependent id.
      const generationScript = runtimeConfig.withProtectedValues((values) =>
        eveServerGenerationScript(generationId, imageTag, values));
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
      if (recordedGeneration !== undefined && recordedGeneration !== "" &&
        recordedGeneration !== generationId) {
        const recordedScript = runtimeConfig.withProtectedValues((values) =>
          eveServerGenerationScript(recordedGeneration, `eden-runtime:${recordedGeneration}`, values));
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

      await stageEveServerImage(link, imageTag, pinnedEveDockerEnvironment(), eveDockerHostArgs(engine.socket));
      checks.push(check("SERVER-STAGE", "passed", "The exact image id is loaded on the server; the old version kept serving during the transfer."));

      const outcome = await runServerOpTracked("deploy", [generationId, imageTag]);
      if (outcome.status !== "ok") throw operationFailure("deploy", outcome);
      const recordImage = outcome.record.get("currentimage");
      if (recordImage !== imageTag) {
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
      // The tag always leaves with the command; the image is the caller's to discard.
      await engine.mutate(["image", "rm", imageTag], undefined).catch(() => undefined);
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
  return serverFailure("EVE_SERVER_UPDATE_FAILED",
    `The server operation stopped without a verified outcome: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}.`);
}


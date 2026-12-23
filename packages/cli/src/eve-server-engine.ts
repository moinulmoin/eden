/**
 * The laptop side of the small-server engine: probe, upload, stage, launch
 * and watch. Every mutation on the server runs inside the one detached
 * script; this file never performs a server mutation directly, so a lost
 * reply is always settled by reading the server's record, never by repeating
 * a step blindly.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  serverFailure,
  type EveServerConnector,
  type EveServerSession,
} from "./eve-server-connection.js";
import { EveCliError } from "./eve.js";
import { EVE_SERVER_SCRIPT } from "./eve-server-script.js";
import { runEveServerCommand, type EveServerExecResult } from "./eve-server-ssh.js";

export const SERVER_ROOT = "/srv/eden";

/**
 * The engine's connection holder: one caller-verified session at a time,
 * refreshed through the caller only when the transport provably dies. The
 * session multiplexes, so credential expiry never reaches the engine.
 */
export class EveServerLink {
  private current: EveServerSession | undefined;
  private sudoPrefix: string | undefined;
  private failures = 0;

  constructor(private readonly connector: EveServerConnector) {}

  private async session(): Promise<EveServerSession> {
    if (this.current !== undefined) return this.current;
    this.current = await this.connector().catch((error: unknown) => {
      throw serverFailure("EVE_SERVER_UNREACHABLE",
        `The caller could not supply a fresh server connection: ${error instanceof Error ? error.message : "unknown"}.`);
    });
    return this.current;
  }

  private abandon(): void {
    const session = this.current;
    this.current = undefined;
    this.sudoPrefix = undefined;
    void session?.close().catch(() => undefined);
  }

  /**
   * Wrap the command for privilege. Server logins are not root; everything
   * the engine does on the server runs as root through noninteractive sudo.
   */
  private async wrap(session: EveServerSession, command: string): Promise<string> {
    if (this.sudoPrefix === undefined) {
      const probe = await runEveServerCommand(session, "id -u", { timeoutMs: 15_000 });
      if (probe.transport || probe.code !== 0) {
        throw serverFailure("EVE_SERVER_UNREACHABLE", "The server session could not answer its first command.");
      }
      this.sudoPrefix = probe.stdout.trim() === "0" ? "" : "sudo -n ";
    }
    if (this.sudoPrefix === "") return command;
    return `${this.sudoPrefix}bash -c ${shellQuote(command)}`;
  }

  /**
   * Run one command as root, transparently reconnecting through the caller
   * when the transport dies. Every laptop-initiated step is a read, an
   * idempotent upload, or a lock-serialized launch, so retrying after
   * reconnect is always safe.
   */
  async ssh(command: string, options?: {
    readonly input?: string | Uint8Array | NodeJS.ReadableStream;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    /** Commands that must never run twice: the transport failure returns instead of retrying. */
    readonly once?: boolean;
  }): Promise<EveServerExecResult> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const session = await this.session();
      const wrapped = await this.wrap(session, command).catch((error: unknown) => {
        if (error instanceof EveCliError) return undefined;
        throw error;
      });
      if (wrapped === undefined) {
        this.abandon();
        this.failures += 1;
        continue;
      }
      const result = await runEveServerCommand(session, wrapped, options);
      if (!result.transport) {
        this.failures = 0;
        return result;
      }
      this.abandon();
      this.failures += 1;
      // A once command may have run already: re-sending it is the one retry
      // that is never safe, so the caller settles its lost answer by reading.
      if (options?.once === true) return result;
      if (this.failures >= 4) {
        throw serverFailure("EVE_SERVER_UNREACHABLE",
          "The server stayed unreachable across repeated fresh connections.");
      }
      await new Promise((resolvePromise) => { setTimeout(resolvePromise, 1_000 * this.failures); });
    }
    throw serverFailure("EVE_SERVER_UNREACHABLE", "The server connection died and the caller's reconnect also failed.");
  }

  /** Close the current session, if any; the engine calls this when a command ends. */
  async close(): Promise<void> {
    const session = this.current;
    this.current = undefined;
    await session?.close().catch(() => undefined);
  }

  /** The host of the current session, once one is established. */
  currentHost(): string | undefined {
    return this.current?.host;
  }
}

export interface EveServerProbe {
  readonly os: string;
  readonly arch: string;
  readonly docker: "ready" | "installable" | "broken";
  readonly target: { readonly project: string; readonly name: string; readonly environment: string } | undefined;
  readonly portsOccupied: boolean;
  readonly caddyPresent: boolean;
  readonly diskFreeKb: number;
  readonly recordExists: boolean;
  readonly phase: string;
  readonly otherContainers: number;
  readonly currentImage: string | undefined;
}

const PROBE_COMMAND = `
echo "os=$(. /etc/os-release 2>/dev/null; echo \${ID:-unknown})"
echo "arch=$(uname -m)"
if docker info >/dev/null 2>&1; then echo docker=ready; elif command -v docker >/dev/null 2>&1 || command -v apt-get >/dev/null 2>&1; then echo docker=installable; else echo docker=broken; fi
if [ -f ${SERVER_ROOT}/etc/target.env ]; then sed 's/^/target-/' ${SERVER_ROOT}/etc/target.env; fi
echo "caddy=$(docker inspect eden-caddy >/dev/null 2>&1 && echo present || echo absent)"
echo "listeners=$(ss -ltnH 2>/dev/null | awk '{print $4}' | grep -cE ':(80|443)$')"
echo "diskkb=$(df --output=avail -k /srv 2>/dev/null | tail -1 | tr -d ' ')"
echo "record=$(test -f ${SERVER_ROOT}/state/op.env && echo present || echo absent)"
echo "phase=$(grep -E '^phase=' ${SERVER_ROOT}/state/op.env 2>/dev/null | tail -1 | cut -d= -f2-)"
echo "others=$(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -vc '^eden-')"
echo "currentimage=$(grep -E '^currentimage=' ${SERVER_ROOT}/state/op.env 2>/dev/null | tail -1 | cut -d= -f2-)"
`.trim().replaceAll("\n", "; ");

export async function probeEveServer(session: EveServerLink): Promise<EveServerProbe> {
  const out = await session.ssh(PROBE_COMMAND, { timeoutMs: 20_000 });
  if (out.code !== 0) {
    throw serverFailure("EVE_SERVER_PROBE_FAILED", "The server did not answer the read-only probe.");
  }
  const fields = new Map(out.stdout.split("\n").filter((line) => line.includes("=")).map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
  }));
  const targetProject = fields.get("target-project");
  const targetName = fields.get("target-name");
  const targetEnvironment = fields.get("target-environment");
  const listeners = Number(fields.get("listeners") ?? "0");
  const caddyPresent = fields.get("caddy") === "present";
  return {
    os: fields.get("os") ?? "unknown",
    arch: fields.get("arch") ?? "unknown",
    docker: (fields.get("docker") ?? "broken") as EveServerProbe["docker"],
    target: targetProject !== undefined && targetName !== undefined && targetEnvironment !== undefined
      ? { project: targetProject, name: targetName, environment: targetEnvironment }
      : undefined,
    portsOccupied: !caddyPresent && listeners > 0,
    caddyPresent,
    diskFreeKb: Number(fields.get("diskkb") ?? "0") || 0,
    recordExists: fields.get("record") === "present",
    phase: fields.get("phase") ?? "",
    otherContainers: Number(fields.get("others") ?? "0") || 0,
    currentImage: (fields.get("currentimage") ?? "") === "" ? undefined : fields.get("currentimage"),
  };
}

export function assertProbeAcceptable(probe: EveServerProbe, identity: { project: string; name: string; environment: string }): void {
  if (probe.os !== "ubuntu") {
    throw serverFailure("EVE_SERVER_PROBE_FAILED",
      `The server reports os=${probe.os}; this target requires a dedicated Ubuntu server.`);
  }
  if (probe.arch !== "x86_64") {
    throw serverFailure("EVE_SERVER_PROBE_FAILED",
      `The server reports arch=${probe.arch}; the Eve image is linux/amd64 only.`);
  }
  if (probe.docker === "broken") {
    throw serverFailure("EVE_SERVER_PROBE_FAILED",
      "The server has neither a working Docker nor apt-get to install docker.io.");
  }
  if (probe.portsOccupied) {
    throw serverFailure("EVE_SERVER_OCCUPIED",
      "Something already listens on port 80 or 443 and Eden's Caddy is not there; this target needs a dedicated server.");
  }
  if (probe.target !== undefined && (
    probe.target.project !== identity.project || probe.target.name !== identity.name || probe.target.environment !== identity.environment
  )) {
    throw serverFailure("EVE_SERVER_OCCUPIED",
      `This server already serves target ${probe.target.name} (${probe.target.environment}). Use a dedicated server, or remove that target first.`);
  }
}

/** Upload one file over stdin and verify its size; content never appears in argv or output. */
export async function uploadEveServerFile(
  session: EveServerLink,
  path: string,
  contents: string,
  mode: string,
): Promise<void> {
  const bytes = Buffer.byteLength(contents);
  const result = await session.ssh(
    `umask 077; mkdir -p ${SERVER_ROOT}/${path.split("/").slice(0, -1).join("/")} 2>/dev/null; cat > ${SERVER_ROOT}/${path} && chmod ${mode} ${SERVER_ROOT}/${path} && stat -c %s ${SERVER_ROOT}/${path}`,
    { input: contents, timeoutMs: 30_000 },
  );
  if (result.code !== 0 || result.stdout.trim() !== String(bytes)) {
    throw serverFailure("EVE_SERVER_PROBE_FAILED",
      `The upload of ${path} could not be verified on the server.`);
  }
}

export async function uploadEveServerScript(session: EveServerLink): Promise<void> {
  await uploadEveServerFile(session, "bin/eden-server.sh", EVE_SERVER_SCRIPT, "700");
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Generate the per-generation create file. This is the only place runtime
 * secrets exist on the server: one root-only file per generation, written
 * over ssh stdin, sourced by the operation script; values never enter argv,
 * logs, or the image.
 */
export function eveServerGenerationScript(
  generationId: string,
  imageId: string,
  values: Readonly<Record<string, string>>,
): string {
  const names = Object.keys(values).sort();
  const lines = names.map((name) => `export ${name}=${shellQuote(values[name] ?? "")}`);
  const argList = [...names, "WORKFLOW_POSTGRES_URL"]
    .map((name) => `  --env ${shellQuote(name)}`)
    .join("\n");
  return `# Eve generation ${generationId}: runtime secrets for one exact image. Mode 0600, root only.
. /srv/eden/etc/postgres.env
${lines.join("\n")}
export WORKFLOW_POSTGRES_URL="postgres://postgres:\${POSTGRES_PASSWORD}@eden-postgres:5432/postgres"
GEN_ARGS=(
${argList}
  ${shellQuote(imageId)}
)
`;
}

export function eveServerSiteEnv(domain: string | undefined, host: string | undefined): string {
  if (domain !== undefined) return `SITE_HOST=${domain}\n`;
  if (host !== undefined) return `SITE_HOST=${host}\n`;
  return "SITE_HOST=\n";
}

/**
 * Stream the image: docker save | gzip -1 | ssh 'gunzip | docker load'.
 * The image id is checked on both ends after the load; a partial load is
 * discarded by Docker and the next run restages from zero.
 */
export async function stageEveServerImage(
  session: EveServerLink,
  imageId: string,
  localDockerEnv: NodeJS.ProcessEnv,
  localDockerHostArgs: readonly string[],
): Promise<void> {
  const channel = await session.ssh(`docker image inspect -f '{{.Id}}' ${shellQuote(imageId)} 2>/dev/null || echo absent`, { timeoutMs: 20_000 });
  if (channel.stdout.trim() === imageId) return;
  const remote = "gunzip | docker load";
  const child = spawn("sh", ["-c", `docker ${localDockerHostArgs.join(" ")} save ${shellQuote(imageId)} | gzip -1`], {
    env: localDockerEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let saveErr = "";
  child.stderr.on("data", (chunk: Buffer) => { saveErr += chunk.toString("utf8"); });
  const result = await session.ssh(remote, { input: child.stdout, timeoutMs: 60 * 60_000, maxOutputBytes: 64 * 1024 });
  const saveCode = await new Promise<number | null>((resolvePromise) => {
    if (child.exitCode !== null) { resolvePromise(child.exitCode); return; }
    child.on("close", (code) => resolvePromise(code));
    setTimeout(() => resolvePromise(null), 20_000).unref();
  });
  if (result.code !== 0 || saveCode !== 0) {
    child.kill("SIGKILL");
    throw serverFailure("EVE_SERVER_STAGE_FAILED",
      `The image transfer did not complete (save=${String(saveCode)} load=${String(result.code)}${saveErr === "" ? "" : `; ${saveErr.slice(0, 120)}`}).`,
    );
  }
  const verify = await session.ssh(`docker image inspect -f '{{.Id}}' ${shellQuote(imageId)} 2>/dev/null || echo absent`, { timeoutMs: 20_000 });
  if (verify.stdout.trim() !== imageId) {
    throw serverFailure("EVE_SERVER_STAGE_FAILED",
      "The loaded image id does not match the locally built image id.");
  }
}

export type EveServerOperation = "prepare" | "deploy" | "backup" | "restore" | "remove";

function parseRecord(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1));
  }
  return map;
}

export interface EveServerOpOutcome {
  readonly status: "ok" | "failed" | "blocked";
  readonly result: string;
  readonly record: ReadonlyMap<string, string>;
  readonly detail?: string | undefined;
}

const WATCH_DEADLINE_MS = 30 * 60_000;

/**
 * Launch the detached operation and watch the server's record until it
 * finishes. The lock belongs to the script; a lost connection never stops a
 * step. Reconnecting is only ever re-reading state.
 */
export async function runEveServerOperation(
  session: EveServerLink,
  operation: EveServerOperation,
  args: readonly string[],
  options?: {
    readonly onProgress?: (phase: string) => void,
    /** Watch the already-launched run of this nonce instead of launching: the lost-reply and retry path. */
    readonly attach?: string,
    /** Called with the nonce before the launch leaves the laptop, so the caller can persist the pending operation. */
    readonly onLaunching?: (nonce: string) => Promise<void>,
  },
): Promise<EveServerOpOutcome> {
  const argString = args.map((arg) => shellQuote(arg)).join(" ");
  // The nonce is the watcher's anchor and the server's claim: only a result
  // written after this exact line belongs to this launch, and the script
  // refuses a nonce it already ran, so one launch can never run twice.
  const runId = options?.attach ?? randomBytes(8).toString("hex");
  if (options?.attach === undefined) {
    const lockCheck = await session.ssh(
      `mkdir -p ${SERVER_ROOT}/state 2>/dev/null; (flock -n ${SERVER_ROOT}/state/lock -c true 2>/dev/null && echo free || echo busy) 2>/dev/null || echo unknown`,
      { timeoutMs: 20_000 },
    );
    if (lockCheck.stdout.trim() === "busy") {
      throw serverFailure("EVE_SERVER_BUSY", "The server-side operation lock is held; another operation is still running.");
    }
    await options?.onLaunching?.(runId);
    // The launch is sent exactly once: a lost reply is never resent, because
    // the command may already have executed. Its answer is settled by reading
    // the record for this nonce's evidence.
    const launch = await session.ssh(
      `mkdir -p ${SERVER_ROOT}/state 2>/dev/null; echo "run-id=${runId}" >> ${SERVER_ROOT}/state/op.env && cp ${SERVER_ROOT}/bin/eden-server.sh /tmp/eden-op-run.sh && chmod 700 /tmp/eden-op-run.sh && (setsid /tmp/eden-op-run.sh ${runId} ${operation}${argString === "" ? "" : ` ${argString}`} >>${SERVER_ROOT}/state/op.log 2>&1 </dev/null &) && echo launched`,
      { timeoutMs: 20_000, once: true },
    );
    if (launch.code !== 0 || !launch.stdout.includes("launched")) {
      let saw = false;
      for (let attempt = 0; attempt < 4 && !saw; attempt += 1) {
        if (attempt > 0) await delay(2_000);
        const record = await readEveServerRecord(session).catch(() => undefined);
        if (record !== undefined && record.text.includes(`run-id=${runId}`)) saw = true;
      }
      if (!saw) {
        throw serverFailure("EVE_SERVER_LAUNCH_UNPROVEN",
          "The launch reply was lost and the server record shows no trace of the operation, so it never started. Run the same command again.");
      }
      // The launch landed but its reply never arrived: fall into the watch and
      // settle the answer from the record, exactly like a reconnect.
    }
  }
  const deadline = Date.now() + WATCH_DEADLINE_MS;
  const startDeadline = Date.now() + 120_000;
  let sawRun = false;
  let lastPhase = "";
  let freeConfirmations = 0;
  let firstRead = true;
  for (;;) {
    // The first read is immediate: the launch writes its anchor before it
    // returns, so a fast operation is already terminal and a user should not
    // wait a full poll interval for it. Later rounds keep the 2s cadence.
    if (firstRead) { firstRead = false; } else { await delay(2_000); }
    const read = await readEveServerRecord(session).catch(() => undefined);
    if (read !== undefined) {
      const phase = read.map.get("phase") ?? "";
      if (phase !== lastPhase) {
        lastPhase = phase;
        options?.onProgress?.(phase);
      }
      if (eveServerRunStarted(read.text, runId)) sawRun = true;
      const done = eveServerRunResult(read.text, runId);
      if (done !== undefined) {
        return {
          status: done.result === "ok" ? "ok" : done.result.startsWith("blocked") ? "blocked" : "failed",
          result: done.result,
          record: done.record,
          ...(done.record.get("failure-detail") !== undefined ? { detail: done.record.get("failure-detail") } : {}),
        };
      }
    }
    // A killed script never writes its result. The lock is the liveness
    // signal: the script holds it from its first second to its last, so a
    // free lock twice in a row (never on the first read after a result check,
    // which covers the result-write-to-exit window) means the operation died
    // in the phase the record last named — or before it named anything at
    // all, which is interrupted-launch and never a prior run's ok.
    if (operation !== "remove" && read !== undefined && read.text.includes(`run-id=${runId}`)) {
      const lockState = await session.ssh(
        `(flock -n ${SERVER_ROOT}/state/lock -c true 2>/dev/null && echo free || echo busy)`,
        { timeoutMs: 15_000 },
      ).catch(() => undefined);
      if (lockState?.stdout.trim() === "free") {
        freeConfirmations += 1;
      } else {
        freeConfirmations = 0;
      }
      if (freeConfirmations >= 2) {
        const record = read.map;
        if (!sawRun) {
          return { status: "failed", result: "interrupted-launch", record };
        }
        const phase = record.get("phase") ?? "unknown";
        return {
          status: phase === "restoring" ? "blocked" : "failed",
          result: phase === "restoring" ? "blocked-interrupted-restore" : `interrupted-${phase}`,
          record,
        };
      }
    }
    if (operation === "remove") {
      const gone = await session.ssh(`test -e ${SERVER_ROOT} && echo present || echo absent`, { timeoutMs: 15_000 }).catch(() => undefined);
      if (gone?.stdout.trim() === "absent") {
        return { status: "ok", result: "ok", record: new Map() };
      }
    }
    if (!sawRun && Date.now() > startDeadline) {
      throw serverFailure("EVE_SERVER_LAUNCH_UNPROVEN",
        "The operation never appeared in the server's record within two minutes of its launch.");
    }
    if (Date.now() > deadline) {
      throw serverFailure("EVE_SERVER_WATCH_TIMEOUT",
        `The server operation did not finish within ${WATCH_DEADLINE_MS / 60_000} minutes (last phase: ${lastPhase || "none"}).`);
    }
  }
}

export async function readEveServerRecord(session: EveServerLink): Promise<{ readonly text: string; readonly map: Map<string, string> } | undefined> {
  // tail -c server-side: the run-id anchor and every line after it live at the
  // end of the record, so a truncated head can never blind the watcher.
  const out = await session.ssh(`tail -c 262144 ${SERVER_ROOT}/state/op.env 2>/dev/null || echo __absent__`, { timeoutMs: 15_000, maxOutputBytes: 300 * 1024 });
  if (out.code !== 0) return undefined;
  if (out.stdout.trim() === "__absent__") return undefined;
  const text = out.stdout.replace("__absent__", "");
  return { text, map: parseRecord(text) };
}

/**
 * The terminal result of the run the caller launched, or undefined while it
 * still runs. The launch writes `run-id=<nonce>` to the record before the
 * script starts; only a `result=` written after that exact line belongs to
 * this run. A stale terminal result from any earlier operation can never
 * masquerade as this run's, because the nonce exists exactly once.
 */
export function eveServerRunResult(text: string, runId: string): { readonly result: string; readonly record: Map<string, string> } | undefined {
  const anchor = `run-id=${runId}`;
  const anchorAt = text.indexOf(anchor);
  if (anchorAt === -1) return undefined;
  const after = text.slice(anchorAt + anchor.length);
  const runAt = after.indexOf("\nrun=");
  if (runAt === -1) return undefined;
  const rest = after.slice(runAt + 1);
  let consumed = 0;
  for (const line of rest.split("\n")) {
    consumed += line.length + 1;
    if (!line.startsWith("result=")) continue;
    const value = line.slice("result=".length);
    if (value === "" || value === "running") return undefined;
    return { result: value, record: parseRecord(text.slice(0, anchorAt) + rest.slice(0, consumed)) };
  }
  return undefined;
}

/** Whether the script of this launch wrote its first `run=` line: it started. */
export function eveServerRunStarted(text: string, runId: string): boolean {
  const anchor = `run-id=${runId}`;
  const anchorAt = text.indexOf(anchor);
  if (anchorAt === -1) return false;
  return text.slice(anchorAt + anchor.length).includes("\nrun=");
}

export async function listEveServerPairs(session: EveServerLink): Promise<readonly string[]> {
  const out = await session.ssh(
    `for d in ${SERVER_ROOT}/backups/*/; do [ -f "\${d}PAIR-OK" ] && echo "$d"; done 2>/dev/null | sort`,
    { timeoutMs: 15_000 },
  );
  if (out.code !== 0) return [];
  return out.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0).map((line) => line.replace(/\/$/u, ""));
}

/**
 * The newest pair taken while a version served healthily with the database:
 * the only default a restore can trust. A pair without provenance (written
 * before provenance existed, or after a failed migration) is never chosen
 * silently.
 */
export async function provenEveServerPairs(session: EveServerLink): Promise<readonly string[]> {
  const out = await session.ssh(
    `for d in ${SERVER_ROOT}/backups/*/; do [ -f "\${d}PAIR-OK" ] || continue; img=$(sed -n 's/^pairimage=//p' "\${d}pair.env" 2>/dev/null); [ -n "$img" ] && echo "\${d}"; done 2>/dev/null | sort`,
    { timeoutMs: 15_000 },
  );
  if (out.code !== 0) return [];
  return out.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0).map((line) => line.replace(/\/$/u, ""));
}

export async function newestProvenEveServerPair(session: EveServerLink): Promise<string | undefined> {
  return (await provenEveServerPairs(session)).at(-1);
}

/** Prove the removal: no eden-owned containers, volumes, network or images left.
 *  A listing that cannot answer is never absence: any docker failure makes the
 *  whole verification unverifiable. */
export async function verifyEveServerRemoved(session: EveServerLink): Promise<string[]> {
  const out = await session.ssh(
    [
      `docker ps -aq --filter name=^/eden- 2>/dev/null || echo DOCKER-FAILED`,
      `docker volume ls -q --filter name=^eden- 2>/dev/null || echo DOCKER-FAILED`,
      `docker network ls -q --filter name=^eden-net$ 2>/dev/null || echo DOCKER-FAILED`,
      `docker images -a --filter label=eden.eve.generation -q 2>/dev/null || echo DOCKER-FAILED`,
      `test -e ${SERVER_ROOT} && echo srv-present || true`,
    ].join("; echo ---; "),
    { timeoutMs: 20_000 },
  );
  if (out.code !== 0 || out.stdout.includes("DOCKER-FAILED")) return ["unverifiable"];
  return out.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0 && line !== "---");
}

export function serverTargetIdentity(projectRoot: string, name: string, environment: string) {
  return {
    project: createHash("sha256").update(projectRoot).digest("hex"),
    name,
    environment,
  };
}

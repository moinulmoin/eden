/**
 * The laptop side of the small-server engine: probe, upload, stage, launch
 * and watch. Every mutation on the server runs inside the one detached
 * script; this file never performs a server mutation directly, so a lost
 * reply is always settled by reading the server's record, never by repeating
 * a step blindly.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createGzip } from "node:zlib";
import { Transform } from "node:stream";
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

// The run files in lock order, newest first: the order operations actually
// took the server lock, which file mtimes cannot reproduce at nanosecond
// granularity. Files without a sequence — busy results, interrupted launches
// — sort oldest, which is harmless because scans skip them for other reasons.
const RUNS_NEWEST_FIRST = `$(for x in ${SERVER_ROOT}/state/runs/r-*.env; do [ -e "$x" ] || continue; echo "$(sed -n 's/^seq=//p' "$x" 2>/dev/null | head -1) $x"; done 2>/dev/null | sort -rn | sed 's/^[^ ]* //')`;

const PROBE_COMMAND = `
echo "os=$(. /etc/os-release 2>/dev/null; echo \${ID:-unknown})"
echo "arch=$(uname -m)"
if docker info >/dev/null 2>&1; then echo docker=ready; elif command -v docker >/dev/null 2>&1 || command -v apt-get >/dev/null 2>&1; then echo docker=installable; else echo docker=broken; fi
if [ -f ${SERVER_ROOT}/etc/target.env ]; then sed 's/^/target-/' ${SERVER_ROOT}/etc/target.env; fi
echo "caddy=$(docker inspect eden-caddy >/dev/null 2>&1 && echo present || echo absent)"
echo "listeners=$(ss -ltnH 2>/dev/null | awk '{print $4}' | grep -cE ':(80|443)$')"
echo "diskkb=$(df --output=avail -k /srv 2>/dev/null | tail -1 | tr -d ' ')"
echo "record=$(test -f ${SERVER_ROOT}/state/op.env && echo present || echo absent)"
for f in ${RUNS_NEWEST_FIRST}; do p=$(grep -h '^phase=' "$f" 2>/dev/null | tail -1 | cut -d= -f2-); [ -n "$p" ] && break; done; echo "phase=$p"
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
 * A Transform that passes the save stream through byte for byte while parsing
 * tar headers, extracting the config digest the archive's manifest.json names.
 * The config blob is the one identity both Docker image stores preserve:
 * the classic store keys the image by it, and the containerd store rewrites
 * nothing of it — unlike the manifest digest, which only the containerd store
 * keeps. Zero padding ends the stream without ever masking a digest.
 */
class TarConfigDigest extends Transform {
  private buffered = Buffer.alloc(0);
  private skipping = 0;
  private collecting = 0;
  private collected = Buffer.alloc(0);
  configDigest: string | undefined;

  // Reads at most one tar entry header per call. Payload bytes of every entry
  // except the small manifest.json are dropped as they pass, so the stream's
  // memory use stays bounded by one chunk instead of the image's size.
  private scan(): void {
    for (;;) {
      if (this.collecting > 0) {
        if (this.buffered.length === 0) return;
        const take = Math.min(this.collecting, this.buffered.length);
        this.collected = Buffer.concat([this.collected, this.buffered.subarray(0, take)]);
        this.buffered = this.buffered.subarray(take);
        this.collecting -= take;
        if (this.collecting === 0 && this.configDigest === undefined) {
          try {
            const entries = JSON.parse(this.collected.toString("utf8")) as Array<{ Config?: string }>;
            const match = /blobs\/sha256\/([0-9a-f]{64})/u.exec(entries[0]?.Config ?? "");
            if (match !== null) this.configDigest = `sha256:${match[1] as string}`;
          } catch { /* absent means corrupt; the stage check reports it */ }
        }
        continue;
      }
      if (this.skipping > 0) {
        if (this.buffered.length === 0) return;
        const take = Math.min(this.skipping, this.buffered.length);
        this.buffered = this.buffered.subarray(take);
        this.skipping -= take;
        continue;
      }
      if (this.buffered.length < 512) return;
      const header = this.buffered.subarray(0, 512);
      if (header.every((byte) => byte === 0)) { this.buffered = Buffer.alloc(0); return; }
      const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
      const sizeText = header.subarray(124, 136).toString("utf8").replace(/\0.*$/u, "").trim();
      const size = Number.parseInt(sizeText, 8);
      const payload = Math.ceil((Number.isFinite(size) ? size : 0) / 512) * 512;
      this.buffered = this.buffered.subarray(512);
      if (name === "manifest.json" && this.configDigest === undefined) {
        this.collecting = size;
        this.collected = Buffer.alloc(0);
        this.skipping = payload - size;
      } else {
        this.skipping = payload;
      }
    }
  }

  override _transform(chunk: Buffer, _encoding: string, callback: (error?: Error) => void): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    this.scan();
    this.push(chunk);
    callback();
  }

  override _flush(callback: (error?: Error) => void): void {
    this.scan();
    callback();
  }
}

/**
 * Stream the image to the server: docker save | gzip | ssh 'gunzip | docker load'.
 * Identity is the config digest read from the saved archive here and from the
 * re-saved image on the server — the same value in both Docker image stores,
 * so a deploy works whether the laptop's Docker uses the classic or the
 * containerd store. A truncated stream fails the load; a load of anything
 * other than the exact image fails the digest comparison.
 */
/**
 * The config digest of an image on the pinned local engine, read from its own
 * saved archive: the one identity both Docker image stores preserve verbatim.
 * The stream is parsed as it passes, never materialized on disk.
 */
export async function localImageConfigDigest(
  imageRef: string,
  localDockerEnv: NodeJS.ProcessEnv,
  localDockerHostArgs: readonly string[],
): Promise<string | undefined> {
  const child = spawn("docker", [...localDockerHostArgs, "save", imageRef], {
    env: localDockerEnv,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const parser = new TarConfigDigest();
  child.stdout.pipe(parser);
  // Nothing consumes the parsed copy here: resume() keeps the transform's
  // readable side flowing so backpressure never stalls the save stream.
  parser.resume();
  const code = await new Promise<number | null>((resolvePromise) => {
    child.on("close", (exitCode) => resolvePromise(exitCode));
  });
  if (code !== 0) return undefined;
  return parser.configDigest;
}

export async function stageEveServerImage(
  session: EveServerLink,
  imageRef: string,
  localDockerEnv: NodeJS.ProcessEnv,
  localDockerHostArgs: readonly string[],
): Promise<void> {
  const present = await session.ssh(`docker image inspect ${shellQuote(imageRef)} >/dev/null 2>&1 && echo present || echo absent`, { timeoutMs: 20_000 });
  // The reference names this exact generation's image; it lands on the server
  // only through this verified transfer, so presence alone is proof enough.
  if (present.stdout.trim() === "present") return;
  const child = spawn("docker", [...localDockerHostArgs, "save", imageRef], {
    env: localDockerEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let saveErr = "";
  child.stderr.on("data", (chunk: Buffer) => { saveErr += chunk.toString("utf8"); });
  const parser = new TarConfigDigest();
  const gzipped = createGzip({ level: 1 });
  child.stdout.pipe(parser).pipe(gzipped);
  const result = await session.ssh("gunzip | docker load", { input: gzipped, timeoutMs: 60 * 60_000, maxOutputBytes: 64 * 1024 });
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
  const localDigest = parser.configDigest;
  if (localDigest === undefined) {
    throw serverFailure("EVE_SERVER_STAGE_FAILED",
      "The saved archive carried no readable config digest; the image cannot be proven on the server.");
  }
  // The loaded image re-saved on the server must name the same config digest:
  // the one comparison that is byte-identical across both image stores.
  const scan = await session.ssh(
    `docker save ${shellQuote(imageRef)} 2>/dev/null | tar -xO manifest.json 2>/dev/null | grep -oE 'blobs/sha256/[0-9a-f]{64}' | head -1`,
    { timeoutMs: 300_000, maxOutputBytes: 64 * 1024 },
  );
  const serverDigest = scan.stdout.trim().replace("blobs/sha256/", "sha256:");
  if (scan.code !== 0 || serverDigest !== localDigest) {
    throw serverFailure("EVE_SERVER_STAGE_FAILED",
      "The loaded image does not carry the exact config digest of the image that was built; the transfer is not trusted.");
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
  },
): Promise<EveServerOpOutcome> {
  const argString = args.map((arg) => shellQuote(arg)).join(" ");
  // The nonce is the run file's name: exactly one script invocation writes
  // state/runs/r-<nonce>.env, so no record can ever interleave two runs, and
  // the answer is settled by reading that file when the launch reply is lost.
  const runId = randomBytes(8).toString("hex");
  const launch = await session.ssh(
    `mkdir -p ${SERVER_ROOT}/state/runs && cp ${SERVER_ROOT}/bin/eden-server.sh /tmp/eden-op-run.sh && chmod 700 /tmp/eden-op-run.sh && (setsid /tmp/eden-op-run.sh ${runId} ${operation}${argString === "" ? "" : ` ${argString}`} >>${SERVER_ROOT}/state/op.log 2>&1 </dev/null &) && echo launched`,
    { timeoutMs: 20_000, once: true },
  );
  const runPath = `${SERVER_ROOT}/state/runs/r-${runId}.env`;
  if (launch.code !== 0 || !launch.stdout.includes("launched")) {
    let saw = false;
    for (let attempt = 0; attempt < 4 && !saw; attempt += 1) {
      if (attempt > 0) await delay(2_000);
      const probe = await session.ssh(`test -f ${runPath} && echo present || echo absent`, { timeoutMs: 15_000 }).catch(() => undefined);
      if (probe?.stdout.trim() === "present") saw = true;
    }
    if (!saw) {
      throw serverFailure("EVE_SERVER_LAUNCH_UNPROVEN",
        "The launch reply was lost and the server's record shows no trace of the operation, so it never started. Run the same command again: a restore of the same pair refuses itself unless it is genuinely wanted again.");
    }
    // The launch landed but its reply never arrived: fall into the watch and
    // settle the answer from this run's own file, exactly like a reconnect.
  }
  const deadline = Date.now() + WATCH_DEADLINE_MS;
  const startDeadline = Date.now() + 120_000;
  let sawRun = false;
  let lastPhase = "";
  let freeConfirmations = 0;
  let firstRead = true;
  for (;;) {
    // The first read is immediate: the run file appears with the launch, so a
    // fast operation is already terminal and a user should not wait a full
    // poll interval for it. Later rounds keep the 2s cadence.
    if (firstRead) { firstRead = false; } else { await delay(2_000); }
    const read = await readEveServerRunFile(session, runId).catch(() => undefined);
    if (read !== undefined) {
      const phase = read.map.get("phase") ?? "";
      if (phase !== lastPhase) {
        lastPhase = phase;
        options?.onProgress?.(phase);
      }
      if ((read.map.get("run") ?? "") !== "") sawRun = true;
      // The CLI accepts a result only when nonce — the file itself — and
      // operation both match what it launched; a busy launch's own terminal
      // result matches nothing else because a busy file never records an op.
      const resultValue = read.map.get("result") ?? "";
      const opMatches = resultValue === "busy" || (read.map.get("op") ?? "") === operation;
      if (resultValue !== "" && resultValue !== "running" && opMatches) {
        return {
          status: resultValue === "ok" ? "ok" : resultValue.startsWith("blocked") ? "blocked" : "failed",
          result: resultValue,
          record: read.map,
          ...(read.map.get("failure-detail") !== undefined ? { detail: read.map.get("failure-detail") } : {}),
        };
      }
    }
    // A killed script never writes its result. The lock is the liveness
    // signal: the script holds it from its first second to its last, so a
    // free lock twice in a row means the operation died in the phase its run
    // file last named — or before it named anything at all.
    if (operation !== "remove" && read !== undefined) {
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
        if (!sawRun) {
          return { status: "failed", result: "interrupted-launch", record: read.map };
        }
        const phase = read.map.get("phase") ?? "unknown";
        return {
          status: phase === "restoring" ? "blocked" : "failed",
          result: phase === "restoring" ? "blocked-interrupted-restore" : `interrupted-${phase}`,
          record: read.map,
        };
      }
    }
    if (operation === "remove") {
      const gone = await session.ssh(`test -e ${SERVER_ROOT} && echo present || echo absent`, { timeoutMs: 15_000 }).catch(() => undefined);
      if (gone?.stdout.trim() === "absent") {
        return { status: "ok", result: "ok", record: read?.map ?? new Map() };
      }
    }
    if (!sawRun && Date.now() > startDeadline) {
      throw serverFailure("EVE_SERVER_LAUNCH_UNPROVEN",
        "The operation never appeared in the server's record within two minutes of its launch. Run the same command again.");
    }
    if (Date.now() > deadline) {
      throw serverFailure("EVE_SERVER_WATCH_TIMEOUT",
        `The server operation did not finish within ${WATCH_DEADLINE_MS / 60_000} minutes (last phase: ${lastPhase || "none"}).`);
    }
  }
}

/**
 * One run's own file: written by exactly one script invocation. A transport
 * failure is undefined (retry next round); an absent file is the empty run.
 */
export async function readEveServerRunFile(session: EveServerLink, nonce: string): Promise<{ readonly text: string; readonly map: Map<string, string> } | undefined> {
  const out = await session.ssh(`cat ${SERVER_ROOT}/state/runs/r-${nonce}.env 2>/dev/null || echo __absent__`, { timeoutMs: 15_000, maxOutputBytes: 300 * 1024 });
  if (out.code !== 0) return undefined;
  if (out.stdout.trim() === "__absent__") return { text: "", map: new Map() };
  return { text: out.stdout, map: parseRecord(out.stdout) };
}

/**
 * The server's newest finished run: the truth a restore is checked against.
 * Only files that carry both an operation and a terminal result count; an
 * interrupted run has no result and never satisfies the same-pair refusal.
 */
export async function readLatestEveServerRun(session: EveServerLink): Promise<{ readonly operation: string; readonly result: string; readonly map: Map<string, string> } | undefined> {
  // The server's last operation — not its last finished one. An interrupted
  // run is an operation too and lifts the same-pair refusal, because a retry
  // of a restore that died mid-wipe is the only recovery and must be allowed
  // to run. Busy-only and refused runs never ran an operation, so they skip.
  const out = await session.ssh(
    `for f in ${RUNS_NEWEST_FIRST}; do grep -q '^result=refused' "$f" 2>/dev/null && continue; grep -q '^op=' "$f" 2>/dev/null || continue; cat "$f"; echo __endrun__; break; done 2>/dev/null; true`,
    { timeoutMs: 15_000, maxOutputBytes: 300 * 1024 },
  );
  if (out.code !== 0) return undefined;
  const text = out.stdout.split("__endrun__")[0] ?? "";
  if (text.trim() === "") return undefined;
  const map = parseRecord(text);
  const operation = map.get("op") ?? "";
  const result = map.get("result") ?? "";
  if (operation === "") return undefined;
  return { operation, result, map };
}

export async function readEveServerRecord(session: EveServerLink): Promise<{ readonly text: string; readonly map: Map<string, string> } | undefined> {
  // Durable state only: what serves, which generation is current. Run state
  // lives in the per-run files; this file is rewritten atomically under the
  // server lock, so a read never sees a partial write.
  const out = await session.ssh(`cat ${SERVER_ROOT}/state/op.env 2>/dev/null || echo __absent__`, { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  if (out.code !== 0) return undefined;
  if (out.stdout.trim() === "__absent__") return undefined;
  const text = out.stdout.replace("__absent__", "");
  return { text, map: parseRecord(text) };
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

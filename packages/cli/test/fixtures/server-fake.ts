/**
 * A scripted fake server for the small-server engine tests. The seam is
 * runEveServerCommand in eve-server-ssh.js, the one place the engine would
 * spawn ssh; tests install the mock once and point it at the active fake.
 * The fake acts like the real server-side script does: it answers probes,
 * stores stdin uploads, writes an append-only operation record, and finishes
 * operations on the reads the laptop's watch performs, so every test still
 * exercises the real record-reading, lock, and reconnect logic.
 */

import { createHash } from "node:crypto";

type Dispatch = (
  session: unknown,
  command: string,
  options?: { input?: unknown; timeoutMs?: number },
) => Promise<{ code: number | null; stdout: string; stderr: string; transport: boolean }>;

let active: Dispatch | undefined;

export function setActiveServerDispatch(dispatch: Dispatch | undefined): void {
  active = dispatch;
}

/** The vi.mock replacement for runEveServerCommand; delegates to the active fake. */
export async function runServerCommandThroughFake(
  session: unknown,
  command: string,
  options?: { input?: unknown; timeoutMs?: number },
): Promise<{ code: number | null; stdout: string; stderr: string; transport: boolean }> {
  if (active === undefined) {
    return { code: null, stdout: "", stderr: "no active fake server", transport: true };
  }
  return active(session, command, options);
}

async function consumeInput(input: unknown): Promise<string | undefined> {
  if (typeof input === "string") return input;
  if (input instanceof Uint8Array) return Buffer.from(input).toString("utf8");
  if (input !== undefined && input !== null && typeof (input as { pipe?: unknown }).pipe === "function") {
    const chunks: Buffer[] = [];
    for await (const chunk of input as AsyncIterable<Buffer>) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  }
  return undefined;
}

export interface FakeServerOptions {
  readonly os?: string;
  readonly arch?: string;
  readonly docker?: "ready" | "installable" | "broken";
  readonly target?: { readonly project: string; readonly name: string; readonly environment: string };
  readonly portsOccupied?: boolean;
  readonly lockBusy?: boolean;
  readonly phase?: string;
  /** Fail the transport on the Nth ssh command (1-based), once; reconnects count as connections. */
  readonly killTransportAtCommand?: number;
  /** Execute the Nth ssh command fully but lose its reply: the lost-answer simulation. */
  readonly loseReplyAtCommand?: number;
  /** Execute the first ssh command containing this text fully but lose its reply. */
  readonly loseReplyOnInclude?: string;
  /** The terminal result the fake's script writes, default ok. */
  readonly operationResult?: string;
  /** Extra lines the fake's script writes into the record before its terminal result. */
  readonly recordExtra?: readonly string[];
  /** The fake's script dies after writing its run line: no result ever, lock released. */
  readonly scriptDies?: boolean;
  /** The fake's script dies before writing even its run line: only the run-id anchor exists. */
  readonly diesBeforeRun?: boolean;
  /** Pair directories the fake reports as complete backups, oldest first. */
  readonly completePairs?: readonly string[];
  /** Pair directories the fake reports as proven backups, oldest first. */
  readonly provenPairs?: readonly string[];
}

export interface FakeServerState {
  connections: number;
  commands: string[];
  recordLines: string[];
  uploads: Map<string, string>;
  transportKills: number;
  launches: string[];
}

export const FAKE_IMAGE_ID = "sha256:aa168a16a16b09b4ae6daf5416de7f00a16f0a16a16a16a16a16a16a16a16a16";

export function serverTargetProjectHash(projectRoot: string): string {
  return createHash("sha256").update(projectRoot).digest("hex");
}

export function fakeServer(options: FakeServerOptions = {}): {
  connect: () => Promise<{
    host: string; user: string; port: number;
    identityFile: string; userKnownHostsFile: string; controlPath: string;
    close: () => Promise<void>;
  }>;
  state: FakeServerState;
} {
  const state: FakeServerState = {
    connections: 0,
    commands: [],
    recordLines: [],
    uploads: new Map(),
    transportKills: 0,
    launches: [],
  };
  if (options.phase !== undefined) {
    state.recordLines.push("run=deploy 1", "op=deploy", `phase=${options.phase}`);
  }
  const targetLines = options.target === undefined ? [] : [
    `target-project=${options.target.project}`,
    `target-name=${options.target.name}`,
    `target-environment=${options.target.environment}`,
  ];
  const probeOutput = [
    `os=${options.os ?? "ubuntu"}`,
    `arch=${options.arch ?? "x86_64"}`,
    `docker=${options.docker ?? "ready"}`,
    ...targetLines,
    "caddy=absent",
    `listeners=${options.portsOccupied === true ? "2" : "0"}`,
    "diskkb=40000000",
    `record=${options.phase === undefined ? "absent" : "present"}`,
    `phase=${options.phase ?? ""}`,
    "others=0",
  ].join("\n");

  let commandCount = 0;
  let killFired = false;
  let replyLost = false;
  let lockHeld = false;
  let scriptDiedOnce = false;
  let deadRunLine = "";

  const dispatch: Dispatch = async (_session, command, execOptions) => {
    commandCount += 1;
    state.commands.push(command.slice(0, 120));
    if (!killFired && options.killTransportAtCommand !== undefined && commandCount === options.killTransportAtCommand) {
      killFired = true;
      state.transportKills += 1;
      return { code: null, stdout: "", stderr: "Connection closed", transport: true };
    }
    const loseReply = !replyLost && (
      (options.loseReplyAtCommand !== undefined && commandCount === options.loseReplyAtCommand) ||
      (options.loseReplyOnInclude !== undefined && command.includes(options.loseReplyOnInclude)));
    if (loseReply) replyLost = true;
    const input = await consumeInput(execOptions?.input);
    const ok = (stdout: string, code = 0) => loseReply
      ? { code: null, stdout: "", stderr: "Connection closed after the command ran", transport: true }
      : { code, stdout, stderr: "", transport: false };
    if (command === "id -u") return ok("0\n");
    if (command.includes("/etc/os-release")) return ok(`${probeOutput}\n`);
    if (command.startsWith("umask 077; mkdir -p") && input !== undefined) {
      const match = /cat > (\S+)/u.exec(command);
      if (match?.[1] !== undefined) state.uploads.set(match[1], input);
      return ok(`${Buffer.byteLength(input)}\n`);
    }
    if (command.includes("docker image inspect")) return ok(`${FAKE_IMAGE_ID}\n`);
    if (command.includes("flock -n")) return ok(options.lockBusy === true || lockHeld ? "busy\n" : "free\n");
    if (command.includes("cp /srv/eden/bin/eden-server.sh")) {
      const launchMatch = /eden-op-run\.sh (\w+) (\w+)/u.exec(command);
      const nonce = launchMatch?.[1] ?? "unknown";
      const operation = launchMatch?.[2] ?? "unknown";
      if (state.launches.includes(nonce)) {
        // The server refuses a nonce it already ran: the duplicate launch is a no-op.
        return ok("launched\n");
      }
      state.launches.push(nonce);
      const runIdMatch = /run-id=([0-9a-f]+)/u.exec(command)?.[1];
      if (runIdMatch !== undefined) state.recordLines.push(`run-id=${runIdMatch}`);
      if (options.diesBeforeRun === true) {
        // The script died before its first line: the anchor is in the record
        // but no run= ever appears, and the lock is free immediately.
        lockHeld = false;
        return ok("launched\n");
      }
      state.recordLines.push(`run=${operation} ${Date.now()}`, `op=${operation}`);
      lockHeld = true;
      return ok("launched\n");
    }
    if (command.includes("tail -c 262144 /srv/eden/state/op.env")) {
      if (options.scriptDies === true && !scriptDiedOnce && lockHeld && state.recordLines.some((line) => line.startsWith("run="))) {
        scriptDiedOnce = true;
        deadRunLine = state.recordLines.filter((line) => line.startsWith("run=")).at(-1) ?? "";
        // The script died silently after writing one phase line: the lock is
        // released and no result ever appears for this run.
        if (!state.recordLines.some((line) => line === "phase=migrating")) {
          state.recordLines.push("phase=migrating");
        }
        lockHeld = false;
        return ok(`${state.recordLines.join("\n")}\n`);
      }
      const lines = [...state.recordLines];
      const lastRunAt = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.startsWith("run=")).at(-1)?.index;
      const lastRunLine = lines.filter((line) => line.startsWith("run=")).at(-1) ?? "";
      if (lastRunAt !== undefined && lastRunLine !== deadRunLine && !lines.slice(lastRunAt).some((line) => line.startsWith("result="))) {
        const opLine = state.recordLines.filter((line) => line.startsWith("op=")).at(-1) ?? "";
        if (opLine === "op=deploy") {
          state.recordLines.push(
            "old=sha256:00", `new=${FAKE_IMAGE_ID}`, "generation=server-fakegen", `currentimage=${FAKE_IMAGE_ID}`,
          );
          lines.push(
            "old=sha256:00", `new=${FAKE_IMAGE_ID}`, "generation=server-fakegen", `currentimage=${FAKE_IMAGE_ID}`,
          );
        }
        if (opLine === "op=backup") {
          state.recordLines.push("pair=/srv/eden/backups/p1");
          lines.push("pair=/srv/eden/backups/p1");
        }
        for (const extra of options.recordExtra ?? []) {
          state.recordLines.push(extra);
          lines.push(extra);
        }
        const terminal = `result=${options.operationResult ?? "ok"}`;
        state.recordLines.push(terminal);
        lines.push(terminal);
        lockHeld = false;
      }
      return ok(`${lines.join("\n")}\n`);
    }
    if (command.includes("echo srv-present")) return ok("---\n---\n---\n---\n");
    if (command.includes("test -e /srv/eden")) return ok("absent\n");
    if (command.includes("docker ps -aq") || command.includes("docker volume ls")) return ok("---\n---\n---\n---\n");
    if (command.includes("/srv/eden/backups/") && command.includes("pairimage=")) {
      return ok(options.provenPairs === undefined ? "" : `${options.provenPairs.map((pair) => `${pair}/`).join("\n")}\n`);
    }
    if (command.includes("/srv/eden/backups/")) {
      return ok(options.completePairs === undefined ? "" : `${options.completePairs.map((pair) => `${pair}/`).join("\n")}\n`);
    }
    return ok("");
  };

  const connect = async () => {
    state.connections += 1;
    setActiveServerDispatch(dispatch);
    return {
      host: "203.0.113.10",
      user: "ubuntu",
      port: 22,
      identityFile: "/fixture/key",
      userKnownHostsFile: "/fixture/kh",
      controlPath: "/fixture/ctl",
      close: () => Promise.resolve(),
    };
  };

  return { connect, state };
}

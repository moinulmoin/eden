/**
 * Command spawning for the small-server engine. Each command is one fresh ssh
 * invocation multiplexed over the caller-verified ControlMaster session: no
 * new authentication ever happens inside the engine. The authentication
 * options are passed anyway so that a dead master fails closed — ssh's
 * direct-connect fallback then hits the closed firewall or the pinned host
 * key requirement and dies, which the engine treats as a dead transport and
 * settles through the caller, never through an unverified path. Secrets
 * travel only on stdin.
 */

import { spawn } from "node:child_process";

import { serverFailure, type EveServerSession } from "./eve-server-connection.js";

export interface EveServerExecResult {
  /** The remote command's exit code, or null when the transport died first. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** True when ssh itself failed or was killed: the remote command may still
   *  have run or be running. */
  readonly transport: boolean;
}

export function eveServerSessionArguments(session: EveServerSession): readonly string[] {
  if (
    typeof session.host !== "string" || session.host.length === 0 || /[\s/\\@]/u.test(session.host) ||
    !Number.isInteger(session.port) || session.port < 1 || session.port > 65535 ||
    typeof session.user !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/u.test(session.user) ||
    typeof session.controlPath !== "string" || session.controlPath.length === 0 || session.controlPath.length > 100 ||
    /[\r\n\0]/u.test(session.controlPath + session.identityFile + session.userKnownHostsFile)
  ) {
    throw serverFailure("EVE_SERVER_CONNECTION_INVALID",
      "The ssh session the caller supplied is malformed: host, user or one of the paths failed validation.");
  }
  return [
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ControlMaster=no",
    "-o", `ControlPath=${session.controlPath}`,
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${session.userKnownHostsFile}`,
    "-o", "ConnectTimeout=10",
    "-o", "LogLevel=ERROR",
    "-i", session.identityFile,
    "-p", String(session.port),
    `${session.user}@${session.host}`,
  ];
}

export function runEveServerCommand(
  session: EveServerSession,
  command: string,
  options?: {
    readonly input?: string | Uint8Array | NodeJS.ReadableStream;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  },
): Promise<EveServerExecResult> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const maxOutputBytes = options?.maxOutputBytes ?? 1024 * 1024;
  const args = eveServerSessionArguments(session);
  return new Promise<EveServerExecResult>((resolvePromise) => {
    const child = spawn("ssh", [...args, command], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let settled = false;
    const finish = (result: EveServerExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref();
    const cap = (current: string, chunk: Buffer) => {
      if (truncated) return current;
      const next = current + chunk.toString("utf8");
      if (next.length > maxOutputBytes) {
        truncated = true;
        return next.slice(0, maxOutputBytes);
      }
      return next;
    };
    child.stdout.on("data", (chunk: Buffer) => { stdout = cap(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = cap(stderr, chunk); });
    child.on("error", (error) => finish({ code: null, stdout, stderr: String(error.message), transport: true }));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        finish({ code: null, stdout, stderr, transport: true });
        return;
      }
      // Exit 255 is reserved for the ssh transport itself; the server-side
      // script and its commands are written never to use it.
      finish({ code, stdout, stderr, transport: code === 255 });
    });
    const input = options?.input;
    if (input === undefined) {
      child.stdin.end();
    } else if (typeof input === "string" || input instanceof Uint8Array) {
      child.stdin.write(input, () => child.stdin.end());
    } else {
      const stream = input as NodeJS.ReadableStream & { destroy?: () => void };
      input.on("error", () => child.stdin.destroy());
      input.pipe(child.stdin);
      child.stdin.on("error", () => stream.destroy?.());
    }
  });
}

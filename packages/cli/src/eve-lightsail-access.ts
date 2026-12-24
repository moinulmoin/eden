import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AwsApi, AwsData, AwsClock } from "./eve-aws-api.js";
import { AwsRequestFailure, beforeDeadline, object } from "./eve-aws-api.js";
import { awsFailure } from "./eve-aws-contract.js";
import { EveCliError } from "./eve.js";
import { LS_SESSION_PREFIX } from "./eve-lightsail-contract.js";

// Strict ssh access to a Lightsail server, exactly as the server engine (EDEN-130) consumes it. The contract both
// sides implement, structurally typed, no imports across the boundary:
//
//   host              the server's public IPv4 (also the <host>.sslip.io site name)
//   user              the ssh login ("ubuntu")
//   port              22
//   identityFile      the temporary private key; system ssh picks up the sibling -cert.pub automatically
//   userKnownHostsFile  host keys pinned from GetInstanceAccessDetails, strict verification, no fallback
//   controlPath       control socket of an ALREADY-OPEN verified session; multiplexing needs no re-authentication
//   close()           idempotent; safe from both sides, any order, any count
//
// Facts from the live test (reports/EDEN-131.md): every access-details call returns fresh key and certificate
// material valid exactly 13 minutes and expiresAt never populates, so nothing is ever cached across connect() calls.
// The API's host publicKey is bare base64 without the algorithm prefix; established sessions survive closing 22.

export interface EveLightsailSession {
  readonly host: string;
  readonly user: string;
  readonly port: 22;
  readonly identityFile: string;
  readonly userKnownHostsFile: string;
  readonly controlPath: string;
  close(): Promise<void>;
}

export interface EveLightsailAccessDetails {
  readonly user: string;
  readonly privateKey: string;
  readonly certKey: string;
  readonly hostKeyLines: readonly string[];
}

export interface EveLightsailSshRunner {
  run(argv: readonly string[]): Promise<{ readonly code: number | null; readonly stderr: string }>;
}

// The default runner: system ssh, never a shell, stderr truncated for diagnostics.
export function systemSshRunner(): EveLightsailSshRunner {
  return {
    run: (argv) => new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("ssh", [...argv], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 4096) stderr += chunk;
      });
      child.on("error", rejectPromise);
      // The last non-empty line, never the first: ssh prints transport and authentication noise before the line
      // that says why the connection failed, and the first line alone hid the real reason in a live run.
      child.on("close", (code) => {
        const lines = stderr.trim().split("\n").filter((line) => line.trim() !== "");
        resolvePromise({ code, stderr: (lines[lines.length - 1] ?? "").slice(0, 200) });
      });
    }),
  };
}

export interface EveLightsailAccessDeps {
  readonly ssh?: EveLightsailSshRunner;
  readonly clock?: AwsClock;
  readonly sessionRoot?: string;
  /** Total budget for sshd answering after the instance is running; first boots answer within about a minute. */
  readonly connectBudgetMs?: number;
}

function sessionFailure(message: string): never {
  throw awsFailure("EVE_LS_SESSION_FAILED", message);
}

// How long the access-details read waits for Lightsail to witness the host keys before giving up: the keys
// appear within seconds once port 22 is reachable for Lightsail and sshd is up, so two minutes is generous.
export const LS_HOST_KEY_BUDGET_MS = 120_000;

// Read one access-details reply and strictly validate it, returning undefined while the host keys are merely
// unwitnessed: Lightsail collects them over port 22 itself, so an empty list is the service's own lag, never a
// session failure. Every other field the ssh session depends on must be present and shaped on the first reply;
// expiresAt is never trusted (it never populates) and never read. Nothing in a failure message carries the
// certificate or the key material: the certificate's key id can contain the account number.
async function readAccessDetailsOnce(
  api: AwsApi, instanceName: string, ip: string,
): Promise<EveLightsailAccessDetails | undefined> {
  const reply = object((await api.read("GetInstanceAccessDetails", { instanceName })).accessDetails);
  const details = reply as AwsData | undefined;
  if (details === undefined) sessionFailure("AWS did not return SSH access details for the server.");
  const user = details.username;
  const privateKey = details.privateKey;
  const certKey = details.certKey;
  const hostKeys = details.hostKeys;
  if (user !== "ubuntu" || typeof privateKey !== "string" || !privateKey.includes("PRIVATE KEY")) {
    sessionFailure("AWS returned SSH access details that are not the expected Ubuntu key and certificate.");
  }
  // The certificate is any OpenSSH certificate line: a key type ending in -cert-v01@openssh.com followed by the
  // base64 blob. The real one is ecdsa-sha2-nistp256-cert-v01@openssh.com, which no "ssh-" substring check passes.
  if (typeof certKey !== "string") {
    sessionFailure("AWS returned SSH access details that are not the expected Ubuntu key and certificate.");
  }
  const certFields = certKey.trim().split(/\s+/u);
  if (certFields.length < 2 ||
      !/^[a-z0-9-]+-cert-v01@openssh\.com$/u.test(certFields[0] ?? "") ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(certFields[1] ?? "")) {
    sessionFailure("AWS returned an SSH certificate that is not an OpenSSH certificate line.");
  }
  if (!Array.isArray(hostKeys) || hostKeys.length === 0) return undefined;
  const lines: string[] = [];
  for (const hostKey of hostKeys) {
    const row = object(hostKey);
    const algorithm = row?.algorithm;
    const publicKey = row?.publicKey;
    if (typeof algorithm !== "string" || !/^[a-z0-9-]+$/u.test(algorithm) ||
        typeof publicKey !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(publicKey)) {
      sessionFailure("AWS returned a host key without a usable algorithm and public key.");
    }
    // The correction the live test proved: the API key is bare base64, so the line is rebuilt with the algorithm.
    lines.push(`${ip} ${algorithm as string} ${publicKey as string}`);
  }
  return { user: user as string, privateKey: privateKey as string, certKey: certKey as string, hostKeyLines: lines };
}

// The access-details read with its bounded wait: host keys appear only after Lightsail's own probe of port 22
// reaches sshd, which is why the firewall carries the lightsail-connect alias whenever this runs. An unconfirmed
// transport blip on one read retries like every other settle poll; denials and validation failures fail at once.
export async function fetchAccessDetails(
  api: AwsApi, clock: AwsClock, instanceName: string, ip: string,
): Promise<EveLightsailAccessDetails> {
  const details = await beforeDeadline(clock, LS_HOST_KEY_BUDGET_MS, async () => {
    const once = await readAccessDetailsOnce(api, instanceName, ip).catch((error: unknown) => {
      if (error instanceof AwsRequestFailure && error.response.kind === "unknown") return undefined;
      throw error;
    });
    return once;
  });
  if (details === undefined) {
    sessionFailure(
      `AWS returned no host keys to pin within ${Math.round(LS_HOST_KEY_BUDGET_MS / 1000)} seconds. ` +
      "Lightsail witnesses them over port 22 itself; check the instance's firewall in the Lightsail console " +
      "(instance, Networking): port 22 must be open for the lightsail-connect source while a command runs, " +
      "then run the same command again.");
  }
  return details;
}

function sshArgs(session: Omit<EveLightsailSession, "close">, extra: readonly string[]): string[] {
  return [
    "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
    // Host trust comes from exactly one source: the keys the API returned. The user file replaces the whole user
    // list; the global files point at /dev/null; any KnownHostsCommand is replaced by "none" — never /bin/true:
    // macOS has no /bin/true, and ssh printed its stat failure ahead of every real reason a connection failed.
    "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${session.userKnownHostsFile}`,
    "-o", "GlobalKnownHostsFile=/dev/null", "-o", "KnownHostsCommand=none",
    "-o", `IdentityFile=${session.identityFile}`, "-o", `ControlPath=${session.controlPath}`,
    "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
    "-p", String(session.port), ...extra, `${session.user}@${session.host}`,
  ];
}

// OpenSSH first binds the control socket at its path plus 17 characters; macOS allows 103 bytes, Linux 107.
export function lightsailSessionRoot(root: string = tmpdir()): string {
  const bound = Buffer.byteLength(join(root, `${LS_SESSION_PREFIX}XXXXXX`, "ctl")) + 17;
  return bound > (process.platform === "linux" ? 107 : 103) ? "/tmp" : root;
}

// Establish one verified ssh session to the server: fresh credentials in a short, private temp directory; a
// ControlMaster that survives the firewall closing port 22; a multiplexed round trip proving the socket works.
// On failure the temp directory is always removed and nothing is left listening.
export async function openLightsailSession(
  details: EveLightsailAccessDetails, ip: string, deps: EveLightsailAccessDeps = {},
): Promise<EveLightsailSession> {
  const ssh = deps.ssh ?? systemSshRunner();
  const clock = deps.clock ?? { now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)), jitter: Math.random };
  const root = lightsailSessionRoot(deps.sessionRoot);
  const dir = await mkdtemp(join(root, LS_SESSION_PREFIX)).catch(() => sessionFailure("The SSH session directory could not be created."));
  const wipe = () => rm(dir, { recursive: true, force: true }).then(() => undefined).catch(() => undefined);
  const identityFile = join(dir, "key");
  const session = {
    host: ip, user: details.user, port: 22 as const,
    identityFile, userKnownHostsFile: join(dir, "known_hosts"), controlPath: join(dir, "ctl"),
  };
  try {
    // The certificate must sit beside the key as key-cert.pub: system ssh picks it up automatically.
    await writeFile(identityFile, details.privateKey, { mode: 0o600 });
    await writeFile(`${identityFile}-cert.pub`, details.certKey, { mode: 0o600 });
    await writeFile(session.userKnownHostsFile, `${details.hostKeyLines.join("\n")}\n`, { mode: 0o600 });
    const budget = deps.connectBudgetMs ?? 300_000;
    let lastProblem = "ssh did not answer";
    const master = await beforeDeadline(clock, budget, async () => {
      const attempt = await ssh.run([
        // The master is bound to ten idle minutes: a killed command's orphaned connection dies on its own.
        "-M", "-N", "-f", "-o", "ControlPersist=600",
        ...sshArgs(session, []),
      ]).catch((error: unknown) => ({ code: null, stderr: error instanceof Error ? error.message : "ssh could not start" }));
      if (attempt.code === 0) return true;
      lastProblem = attempt.code === null ? "ssh could not run on this host" : `ssh exited ${attempt.code}: ${attempt.stderr || "no output"}`;
      // A host-key refusal or permission denial inside the first minute of a boot still means sshd is coming up;
      // retrying within the budget is right for every failure shape.
      return undefined;
    });
    if (master !== true) {
      sessionFailure(`The SSH session to the server could not be established within ${Math.round(budget / 1000)} seconds: ${lastProblem}.`);
    }
    // Prove the control socket multiplexes: -O check never opens a direct connection, so a dead master fails here
    // even while port 22 is still open.
    const check = await ssh.run(["-O", "check", "-o", `ControlPath=${session.controlPath}`, `${details.user}@${ip}`]);
    if (check.code !== 0) sessionFailure("The SSH control session did not stay established.");
    const roundTrip = await ssh.run([...sshArgs(session, []), "true"]);
    if (roundTrip.code !== 0) sessionFailure("The SSH session did not complete a verified round trip.");
    // The open session needs neither file again — multiplexing never re-authenticates, proven with real OpenSSH —
    // so the key and certificate are deleted the moment the session stands.
    for (const path of [identityFile, `${identityFile}-cert.pub`]) {
      await rm(path, { force: true }).catch(() => sessionFailure("The SSH key and certificate files could not be deleted after the session opened."));
    }
  } catch (error: unknown) {
    await ssh.run(["-O", "exit", "-o", `ControlPath=${session.controlPath}`, `${details.user}@${ip}`]).catch(() => undefined);
    await wipe();
    throw error;
  }
  let closed = false;
  return {
    ...session,
    async close() {
      if (closed) return;
      await ssh.run(["-O", "exit", "-o", `ControlPath=${session.controlPath}`, `${details.user}@${ip}`]).catch(() => undefined);
      // Cleanup failure is never silently discarded: close reports it and stays open to a retry.
      await rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
        throw new EveCliError({
          code: "EVE_LS_SESSION_FAILED", source: "aws",
          message: `The SSH session directory ${dir} could not be removed${error instanceof Error ? `: ${error.message}` : "."} Remove it by hand; its credentials are dead after 13 minutes.`,
        });
      });
      closed = true;
    },
  };
}

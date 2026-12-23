/**
 * The slice-C boundary of the small-server engine, written down as types.
 *
 * The caller owns making the server, its firewall, and its ssh credentials
 * (slice C). The engine owns everything from the ssh session inward: the
 * image, the containers, the update transaction, backups, restore and
 * removal. Facts that shaped this boundary:
 *
 * - Lightsail ssh credentials live about 13 minutes, and the firewall closes
 *   port 22 the moment a session is verified open. The engine therefore runs
 *   every command multiplexed over the one verified ControlMaster session it
 *   is handed: established sessions survive the closure and the credential
 *   expiry. Reconnecting — the master died, typically because the server
 *   rebooted — always means asking the caller for a fresh session through
 *   `connect`, never re-authenticating inside the engine.
 * - Every laptop-side step is safe to repeat after a lost reply: uploads are
 *   verified bytes, the launch is serialized by the server-side lock, and the
 *   whole mutation then runs as one detached script the laptop only watches.
 *
 * The shape is structural on purpose: the Lightsail half satisfies it without
 * either side importing the other, and so does the disposable-server harness
 * the engine proves itself against.
 */

import { EveCliError } from "./eve.js";

/** One verified ssh session to the server. All fields are the caller's; the
 *  engine only reads them to compose ssh argv. */
export interface EveServerSession {
  /** The server's public IPv4. Also names the no-domain HTTPS site: <host>.sslip.io. */
  readonly host: string;
  /** ssh login, `ubuntu` on the Ubuntu image. */
  readonly user: string;
  readonly port: number;
  /** Temporary private key file; ssh picks up the sibling -cert.pub itself. */
  readonly identityFile: string;
  /** Host keys pinned from the provider's API; strict verification, no fallback. */
  readonly userKnownHostsFile: string;
  /** ControlMaster socket of an already-open verified ssh session. */
  readonly controlPath: string;
  /** Kill the master and wipe the key material. Idempotent; the engine owns calling it. */
  close(): Promise<void>;
}

/**
 * The caller's half of the contract: answer a fresh verified session whenever
 * the engine asks. Implementations open the firewall for the caller's current
 * IPv4 /32 only, mint fresh short-lived credentials, establish and verify the
 * ControlMaster session, then close port 22 again with read-back. The engine
 * calls it once per command and again only when a session provably died —
 * possibly several times in one command across server reboots.
 */
export type EveServerConnector = () => Promise<EveServerSession>;

export type EveServerFailureCode =
  | "EVE_SERVER_CONNECTION_INVALID"
  | "EVE_SERVER_UNREACHABLE"
  | "EVE_SERVER_PROBE_FAILED"
  | "EVE_BUILD_FAILED"
  | "EVE_SERVER_BUSY"
  | "EVE_SERVER_OCCUPIED"
  | "EVE_SERVER_NOT_DEPLOYED"
  | "EVE_SERVER_EXTERNAL_DATABASE"
  | "EVE_SERVER_LOW_DISK"
  | "EVE_SERVER_STAGE_FAILED"
  | "EVE_SERVER_LAUNCH_UNPROVEN"
  | "EVE_SERVER_UPDATE_FAILED"
  | "EVE_SERVER_MIGRATION_FAILED"
  | "EVE_SERVER_PROBE_DB_FAILED"
  | "EVE_SERVER_HEALTH_FAILED"
  | "EVE_SERVER_BACKUP_FAILED"
  | "EVE_SERVER_RESTORE_FAILED"
  | "EVE_SERVER_REMOVE_FAILED"
  | "EVE_SERVER_BLOCKED_RESTORE"
  | "EVE_SERVER_INCONSISTENT"
  | "EVE_SERVER_WATCH_TIMEOUT"
  | "EVE_SERVER_PUBLIC_UNVERIFIED"
  | "EVE_SERVER_ALREADY_RESTORED"
  | "EVE_SERVER_SECRET_LEAK";

const SERVER_REMEDIATIONS: Readonly<Record<EveServerFailureCode, string>> = {
  EVE_SERVER_CONNECTION_INVALID: "Fix the ssh connection the caller supplied: host, user, key material and the pinned host key, then retry the same command.",
  EVE_SERVER_UNREACHABLE: "Check the server is up and the firewall lets this machine reach ssh, then retry the same command; the engine reconnects through the caller.",
  EVE_SERVER_PROBE_FAILED: "The server is not the dedicated Ubuntu-with-Docker host this target requires. Fix what the message names, or remove the agent with the remove command, then retry.",
  EVE_BUILD_FAILED: "Read the failed build check, resolve its cause on the local Docker engine, then retry the same deploy.",
  EVE_SERVER_BUSY: "Another operation holds the server lock. Wait for it to finish, then retry the same command; the next deploy finishes any interrupted update from the server's own record.",
  EVE_SERVER_OCCUPIED: "This server already serves a different target, or something else listens on port 80 or 443. Use a dedicated server, or remove the other target first.",
  EVE_SERVER_NOT_DEPLOYED: "This server has no deployed agent. Run the deploy command first, or use remove to clean a partially removed server.",
  EVE_SERVER_EXTERNAL_DATABASE: "Remove WORKFLOW_POSTGRES_URL from the env file; the server target owns its included Postgres. External databases are not supported.",
  EVE_SERVER_LOW_DISK: "Free space on the server or use a larger disk, then retry the same command; the image transfer needs the size the message names.",
  EVE_SERVER_STAGE_FAILED: "Retry the same command. The image transfer restarts from zero; the old version keeps serving throughout.",
  EVE_SERVER_LAUNCH_UNPROVEN: "Retry the same command. The server-side operation either never started or runs detached and finishes on its own; the next command reads its record.",
  EVE_SERVER_UPDATE_FAILED: "Rerun the same deploy. The server's record holds the phase and ids; the next deploy finishes the interrupted update forward. Before the backup checkpoint the old version may already have resumed.",
  EVE_SERVER_MIGRATION_FAILED: "Do not restart the old version. Restore returns the agent to the newest backup proven against a healthy version and never needs the failed migration; or fix the migration cause and rerun the same deploy.",
  EVE_SERVER_PROBE_DB_FAILED: "Check the included Postgres container on the server, then rerun the same deploy; the next deploy finishes forward from the record.",
  EVE_SERVER_HEALTH_FAILED: "The new version did not report ready. Read the container logs on the server, fix the cause, then rerun the same deploy; the recorded backup pair is the restore point.",
  EVE_SERVER_BACKUP_FAILED: "Retry the backup command. An incomplete pair is never trusted and is removed by the next cleanup.",
  EVE_SERVER_RESTORE_FAILED: "Retry the restore command with the older proven pair the remediation names, or deploy again when none remains. A partial restore is never trusted.",
  EVE_SERVER_REMOVE_FAILED: "Inspect the named resources on the server, remove them by exact id, then retry the remove command.",
  EVE_SERVER_BLOCKED_RESTORE: "A restore was interrupted mid-wipe; the database state is unknown. Rerun the restore command, or remove the agent.",
  EVE_SERVER_INCONSISTENT: "The server's record contradicts the live containers. Inspect the record at /srv/eden/state/op.env and the exact containers before retrying; never restart the old version after a migration intent.",
  EVE_SERVER_WATCH_TIMEOUT: "The server stopped reporting progress. Check the server is up, then retry the same command; an interrupted update finishes forward from the server's record.",
  EVE_SERVER_PUBLIC_UNVERIFIED: "The operation is done and must not be repeated. Check that DNS resolves the name to the server, that ports 80 and 443 are open to it, and open the address the message names.",
  EVE_SERVER_ALREADY_RESTORED: "The pair was already restored and running it again discards everything since. Add --again to the restore command only when discarding the newer conversations is exactly what you want.",
  EVE_SERVER_SECRET_LEAK: "A runtime secret appeared outside its protected channel. Rotate the leaked values, then retry; report the leak channel.",
};

export function serverFailure(code: EveServerFailureCode, message: string, remediation?: string): EveCliError {
  return new EveCliError({ code, message, source: "server", remediation: remediation ?? SERVER_REMEDIATIONS[code] });
}

export function serverFailureCode(code: string): code is EveServerFailureCode {
  return code in SERVER_REMEDIATIONS;
}

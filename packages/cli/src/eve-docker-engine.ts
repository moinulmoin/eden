import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

import { dockerInspectAbsent } from "./eve-docker-inspect.js";
import { EveCliError } from "./eve.js";

const exec = promisify(execFile);
export const DOCKER_IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
export const DOCKER_OBJECT_ID = /^[a-f0-9]{64}$/u;
export const DOCKER_SESSIONS = "/workspace/.eve/sandbox-cache/just-bash/sessions";
export const DOCKER_PORT = "8080/tcp";

const DOCKER_REMEDIATIONS: Readonly<Record<string, string>> = {
  CLEANUP_UNVERIFIED: "Keep .eden/eve-deploy/providers/docker/ and verify only the recorded resources on the selected engine before retrying.",
  DEPLOY_INDETERMINATE: "Check that the Docker engine is running, then rerun the same eden command; it picks up where this run stopped. Keep .eden/eve-deploy/providers/docker/.",
  EVE_DEPLOYMENT_FAILED: "Read the last check and the target's records under .eden/eve-deploy/providers/docker/. Resolve the cause before retrying with --target docker and the same selectors.",
  EVE_DEPLOY_LOCK_RELEASE_UNPROVEN: "Keep .eden/eve-deploy/providers/docker/ and inspect the exact project lock and daemon reservation. Do not steal a running or stale reservation.",
  EVE_DESTROY_ABSENCE_UNPROVEN: "Keep the Docker records and verify the recorded resources on the selected engine. Retry eden destroy --target docker with the same selectors only after resolving the cause.",
  EVE_DESTROY_POINTER_UNCLEARED: "Check that the Docker target's directory under .eden/eve-deploy/providers/docker/ is writable, then rerun eden destroy --target docker with the same selectors.",
  EVE_DOCKER_DAEMON_UNAVAILABLE: "Start or upgrade the selected local Docker engine to version 28 or later and retry.",
  EVE_DOCKER_DELETE_DATA_REQUIRED: "Copy out any files you need from the sandboxes, then rerun eden destroy --target docker with --delete-data and the same selectors.",
  EVE_DOCKER_SANDBOX_IN_USE: "Use another Docker engine for this target, or destroy the named target first with eden destroy --target docker --delete-data. If that project is gone, see EVE_DOCKER_SANDBOX_IN_USE in docs/troubleshooting.md for what to remove.",
  EVE_DOCKER_SANDBOX_TEMPLATE: "Nothing was switched: a version already serving keeps serving. Fix the cause the message names (remove or rename a foreign image, or fix the Docker engine) and rerun eden deploy.",
  EVE_DOCKER_SANDBOX_SCRATCH: "Keep anything you need outside the sandbox.",
  EVE_DOCKER_DATABASE_SHARED: "Give this target its own database, or destroy the other target first.",
  EVE_DOCKER_ENGINE_MISMATCH: "Select the engine recorded for this target and retry.",
  EVE_DOCKER_WORLD_REQUIRED: "Configure compiled @workflow/world-postgres paired with Eve and rerun preflight.",
  EVE_DOCKER_POSTGRES_UNAVAILABLE: "Supply a direct, unpooled WORKFLOW_POSTGRES_URL reachable from the container and rerun preflight.",
  EVE_DOCKER_PORT_UNAVAILABLE: "Free the recorded loopback port and retry; Eden won't change the origin.",
  EVE_DOCKER_OWNERSHIP_UNPROVEN: "Rerun the same eden command once; it finishes an interrupted run. If it refuses again, keep the local evidence and inspect the exact Docker resources.",
  EVE_DOCKER_IMAGES_RETAINED: "Inspect the listed image IDs and remove them only if they are no longer needed.",
  EVE_EXECUTION_FAILED: "Run eden preflight --target docker with the same selectors and resolve any failed checks before retrying.",
  EVE_PREFLIGHT_FAILED: "Fix each failed check using its remediation, then rerun eden preflight --target docker with the same selectors.",
};

export function dockerFailure(code: string, message: string, remediation = DOCKER_REMEDIATIONS[code]): EveCliError {
  return new EveCliError({ code, message, source: "docker", ...(remediation === undefined ? {} : { remediation }) });
}

export function unproven(message: string): never {
  throw dockerFailure("EVE_DOCKER_OWNERSHIP_UNPROVEN", message);
}

function clientEnv(pinned: boolean): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    ...(pinned ? {} : { DOCKER_CONTEXT: process.env.DOCKER_CONTEXT }),
  };
}

async function command(
  cwd: string,
  socket: string | undefined,
  args: readonly string[],
  values?: Readonly<Record<string, string>>,
  timeout = 60_000,
): Promise<string> {
  const result = await exec("docker", [...(socket === undefined ? [] : ["--host", socket]), ...args], {
    cwd,
    env: { ...values, ...clientEnv(socket !== undefined) },
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  return result.stdout.trim();
}

function commandError(error: unknown): string {
  return typeof error === "object" && error !== null && "stderr" in error && typeof error.stderr === "string"
    ? error.stderr
    : "";
}

async function engineInfo(cwd: string, socket: string): Promise<string> {
  const value = await command(cwd, socket, ["info", "--format", "{{.OSType}} {{.ID}} {{.ServerVersion}}"]).catch(() => "");
  const details = /^linux ([a-zA-Z0-9:_-]{8,128}) ([^\s]+)$/u.exec(value);
  const id = details?.[1];
  const version = details?.[2];
  if (id === undefined || version === undefined) {
    throw dockerFailure("EVE_DOCKER_DAEMON_UNAVAILABLE", "A local Linux Docker engine with an exact daemon ID could not be verified.");
  }
  const major = /^(\d+)\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.exec(version)?.[1];
  if (major === undefined || Number(major) < 28 || /(?:rc|beta|alpha|dev)/iu.test(version)) {
    throw dockerFailure("EVE_DOCKER_DAEMON_UNAVAILABLE",
      "Docker targets require a stable engine version 28 or later for loopback publishing.");
  }
  return id;
}

export interface DockerEngine {
  readonly socket: string;
  readonly id: string;
  assertPinned(): Promise<void>;
  read(args: readonly string[]): Promise<string>;
  mutate(args: readonly string[], values?: Readonly<Record<string, string>>): Promise<string>;
  /** A long-running mutation whose failure matters to the person: returns the end of Docker's error output. */
  script(args: readonly string[], values?: Readonly<Record<string, string>>): Promise<string | undefined>;
  inspect<T>(kind: "container" | "network" | "volume" | "image", identifier: string, fields: readonly string[]): Promise<T | undefined>;
}

export async function selectDockerEngine(cwd: string): Promise<DockerEngine> {
  let socket: string;
  try {
    let host = process.env.DOCKER_CONTEXT ? undefined : process.env.DOCKER_HOST;
    if (!host) {
      const context = await command(cwd, undefined, ["context", "show"]);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(context)) throw new Error();
      host = await command(cwd, undefined, ["context", "inspect", "--format", '{{ (index .Endpoints "docker").Host }}', context]);
    }
    const path = host.startsWith("unix://") ? host.slice(7) : "";
    if (!isAbsolute(path) || /[\r\n?#\0]/u.test(path)) throw new Error();
    const canonical = await realpath(path);
    if (!(await lstat(canonical)).isSocket()) throw new Error();
    socket = `unix://${canonical}`;
  } catch {
    throw dockerFailure("EVE_DOCKER_DAEMON_UNAVAILABLE", "The selected Docker context is not an accessible local Unix socket.");
  }
  const id = await engineInfo(cwd, socket);
  const assertPinned = async () => {
    if (await engineInfo(cwd, socket) !== id) {
      throw dockerFailure("EVE_DOCKER_ENGINE_MISMATCH", "The selected socket no longer identifies the pinned Docker engine.");
    }
  };
  return {
    socket,
    id,
    assertPinned,
    async read(args) {
      try {
        return await command(cwd, socket, args);
      } catch {
        throw dockerFailure("DEPLOY_INDETERMINATE", "Docker did not return a complete resource inventory.");
      }
    },
    async mutate(args, values) {
      await assertPinned();
      try {
        return await command(cwd, socket, args, values);
      } catch (error: unknown) {
        const stderr = commandError(error);
        if (args[0] === "create" && args[1] === "--name" && args[2]?.startsWith("eden-docker-lock-") &&
          /container name .+ is already in use/iu.test(stderr)) {
          throw dockerFailure("EVE_DEPLOY_BUSY", "A Docker mutation reservation already exists for this selector.",
            "Inspect the exact reservation and preserve its evidence. Never steal a running or stale reservation.");
        }
        if (args[0] === "start" && /address already in use|port is already allocated|failed to bind (?:host )?port|ports are not available/iu.test(stderr)) {
          throw dockerFailure("EVE_DOCKER_PORT_UNAVAILABLE", "Docker could not bind the requested loopback port.");
        }
        throw dockerFailure("DEPLOY_INDETERMINATE", "Docker did not confirm the exact requested mutation.");
      }
    },
    async script(args, values) {
      await assertPinned();
      try {
        await command(cwd, socket, args, values, 600_000);
        return undefined;
      } catch (error: unknown) {
        return commandError(error).trim().split("\n").slice(-12).join("\n") || "Docker did not finish the command.";
      }
    },
    async inspect<T>(kind: "container" | "network" | "volume" | "image", identifier: string, fields: readonly string[]): Promise<T | undefined> {
      const format = `[${fields.map((field) => `{{json .${field}}}`).join(",")}]`;
      let text: string;
      try {
        text = await command(cwd, socket, [kind, "inspect", "--format", format, identifier]);
      } catch (error: unknown) {
        if (dockerInspectAbsent(error, kind, identifier)) {
          await assertPinned();
          return undefined;
        }
        throw dockerFailure("DEPLOY_INDETERMINATE", "Docker did not prove the identity or absence of an exact resource.");
      }
      try {
        const parsed: unknown = JSON.parse(text);
        if (!Array.isArray(parsed) || parsed.length !== fields.length) throw new Error();
        return parsed as T;
      } catch {
        throw dockerFailure("DEPLOY_INDETERMINATE", "Docker returned an unreadable resource identity.");
      }
    },
  };
}

export function dockerRuntimeNames(names: readonly string[]): void {
  if (names.some((name) =>
    /^(?:DOCKER(?:_|$)|BUILDKIT(?:_|$)|BUILDX(?:_|$)|COMPOSE(?:_|$)|LD_|DYLD_|(?:HTTP|HTTPS|FTP|NO|ALL)_PROXY$|PATH$|HOME$|TMPDIR$|LANG$|LC_|XDG_|GO(?:DEBUG|ROOT|MAXPROCS|MEMLIMIT|GC)$|SSL_CERT_(?:FILE|DIR)$|NODE_(?:OPTIONS|PATH)$|BASH_ENV$|ENV$|SHELLOPTS$|BASHOPTS$|CBOR_NATIVE_ACCELERATION_DISABLED$)/iu.test(name)
  )) {
    throw dockerFailure("EVE_ENV_RESERVED_VARIABLE", "The explicit env file contains a variable reserved for the Docker client or Eve runtime.");
  }
}

export function directPostgresUrl(value: string | undefined): string {
  try {
    if (value === undefined) throw new Error();
    const url = new URL(value);
    const host = decodeURIComponent(url.hostname);
    if (
      (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
      !host || !url.username || decodeURI(url.pathname.slice(1)).length === 0 ||
      /[\s/,]|-pooler|(?:^|\.)pooler(?:\.|$)|pgbouncer|^(?:localhost\.?$|127(?:\.|$)|\[::1\]$)/iu.test(host) ||
      url.port === "6543" ||
      ["host", "hostaddr", "port", "user", "password", "dbname"].some((key) => url.searchParams.has(key))
    ) throw new Error();
    return value;
  } catch {
    throw dockerFailure("EVE_DOCKER_POSTGRES_UNAVAILABLE", "A direct, container-reachable Postgres URL is required in the explicit env file.");
  }
}

export function dockerDatabaseFingerprint(value: string): string {
  const url = new URL(value);
  const host = decodeURIComponent(url.hostname).toLowerCase().replace(/\.$/u, "");
  const database = decodeURI(url.pathname.slice(1));
  return createHash("sha256").update(JSON.stringify([host, Number(url.port || 5432), database])).digest("hex");
}

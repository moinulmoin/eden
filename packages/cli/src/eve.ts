import { createHash } from "node:crypto";
import { CF_COMMAND, cfAuthCommand } from "./eve-cloudflare-cli.js";

export const EVE_CLI_COMMANDS = [
  "preflight",
  "deploy",
  "destroy",
  "backup",
  "restore",
] as const;

export type EveCliCommand = (typeof EVE_CLI_COMMANDS)[number];
export type EveCliEnvironment = "preview" | "production";
export type EveCliTarget = "cloudflare" | "docker" | "aws";

/** Said wherever Eden asks for, or documents, --allow-docker-socket. */
export const DOCKER_SOCKET_RISK =
  "This gives your project, its dependencies and Eve control of this Docker engine during setup and while serving. " +
  "They can read or erase other containers, databases and host files Docker can access. Use a dedicated machine. " +
  "The agent's shell gets no socket.";

export interface EveCliInvocation {
  readonly kind: "invocation";
  readonly command: EveCliCommand;
  readonly projectRoot: string;
  readonly environment: EveCliEnvironment;
  readonly target?: EveCliTarget;
  /**
   * Absent only on preflight/deploy preview invocations; index.ts derives a
   * deterministic Worker name from the project before execution.
   */
  readonly name?: string;
  readonly envFile?: string;
  /** AWS target only: the public HTTPS domain; absent means <ip>.sslip.io. */
  readonly domain?: string;
  /** AWS target only: the AWS region; absent means the AWS environment or config file, never a silent default. */
  readonly region?: string;
  /** AWS target only: the AWS profile; absent means environment or workload credentials. */
  readonly profile?: string;
  /** Docker target deploy only: consent to give a DockerSandbox project the Docker socket. */
  readonly allowDockerSocket?: boolean;
  /** AWS target, and a DockerSandbox target on Docker, destroy only: required consent to delete the server and its data permanently. */
  readonly deleteData?: boolean;
  /** AWS target restore only: the backup pair path on the server; absent means the newest pair whose version served healthily. */
  readonly pair?: string;
  /** AWS target restore only: run the restore even when this exact pair was already restored — everything since is discarded. */
  readonly again?: boolean;
  /** When true the command prints the machine-readable result object. */
  readonly json?: boolean;
}

export interface EveCliHelp {
  readonly kind: "help";
  readonly scope: EveCliCommand;
  readonly target?: "docker" | "aws";
}

export type ParsedEveInvocation = EveCliHelp | EveCliInvocation;

export interface EveCliExecutionRequest {
  readonly command: EveCliCommand;
  readonly cwd: string;
  readonly projectRoot: string;
  readonly environment: EveCliEnvironment;
  readonly name: string;
  /**
   * The path is intentionally opaque at this boundary. The deployment-safety
   * layer is the only owner allowed to open or parse its contents.
   */
  readonly envFile?: string;
  /** Docker destroy only. */
  readonly deleteData?: boolean;
  /** When true the command prints the machine-readable result object. */
  readonly json?: boolean;
}

export interface EveCliDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly source?: string;
}

export class EveCliError extends Error {
  readonly code: string;
  readonly source: string | undefined;
  readonly diagnostics: readonly EveCliDiagnostic[];
  readonly remediation: string;

  constructor(options: {
    readonly code: string;
    readonly message: string;
    readonly source?: string;
    readonly diagnostics?: readonly EveCliDiagnostic[];
    readonly remediation?: string;
  }) {
    super(options.message);
    this.name = "EveCliError";
    this.code = options.code;
    this.source = options.source;
    this.diagnostics = options.diagnostics ?? [];
    this.remediation = options.remediation ?? eveErrorRemediation(options.code);
  }
}

function eveErrorRemediation(code: string): string {
  switch (code) {
    case "COMMAND_UNKNOWN":
    case "EVE_COMMAND_UNKNOWN":
    case "EVE_ARGUMENT_UNKNOWN":
    case "EVE_OPTION_UNKNOWN":
    case "EVE_OPTION_VALUE_MISSING":
    case "EVE_PROJECT_INVALID":
    case "EVE_PROJECT_REPEATED":
    case "EVE_ENV_INVALID":
    case "EVE_ENV_REPEATED":
    case "EVE_TARGET_INVALID":
    case "EVE_TARGET_REPEATED":
    case "EVE_NAME_INVALID":
    case "EVE_NAME_REPEATED":
    case "EVE_ENV_FILE_INVALID":
    case "EVE_ENV_FILE_REPEATED":
      return "Run eden --help to see supported commands and options.";
    case "EVE_ENV_FILE_UNSUPPORTED":
      return "Rerun eden destroy without --env-file; cleanup needs no application secrets.";
    case "EVE_NAME_REQUIRED":
      return "Rerun with --name <name>. For destroy, use the exact name the deploy printed.";
    case "EVE_NAME_CONTAINER_SHARED":
      return "Rerun with another --name <name>. A name of 61 characters or fewer always gets a Container application of its own.";
    case "EVE_NAME_DERIVATION_FAILED":
      return "Rerun with an explicit --name <name>.";
    case "VERSION_UNAVAILABLE":
    case "EVE_HOST_BUNDLE_UNAVAILABLE":
      return "Reinstall Eden from the published package with your existing package manager.";
    case "EVE_PREFLIGHT_FAILED":
      return "Fix each failed check using its remediation, then rerun eden preflight.";
    case "EVE_DEPLOY_CHECKS_FAILED":
      return "Fix each failed check using its remediation, then rerun eden deploy.";
    case "EVE_DEPLOY_BUSY":
      return "Wait for the other eden run on this name to finish, in either environment, then rerun the same eden command. If that run was killed, confirm no eden process is still running before you remove .eden/eve-deploy/locks/<name>.lock by hand.";
    case "EVE_DEPLOY_LOCK_RELEASE_UNPROVEN":
      return "Confirm no eden process is still running against the name, then remove the stale lock file at .eden/eve-deploy/locks/<name>.lock.";
    case "EVE_DEPLOY_PROMOTION_FAILED":
      return "Inspect the local record under .eden/eve-deploy/targets/<env>-<name>/CURRENT and the live target before retrying.";
    case "EVE_DEPLOYMENT_FAILED":
      return "Read the last check and .eden/eve-deploy/generations/<generation>/deployment.json, resolve the cause, then rerun eden deploy for the same target.";
    case "EVE_RUNTIME_IMAGE_CLEANUP_FAILED":
      return "The deployment is live; do not redeploy. Remove only the recorded local runtime image, or what the failed VAL-LIFE-007 check names in the superseded registry repository.";
    case "EVE_IMAGE_IDENTITY_MISMATCH":
      return "Rerun eden deploy so Eden resolves the image reference from the verified local image again.";
    case "EVE_IMAGE_IDENTITY_UNAVAILABLE":
      return "Rebuild with the pinned Docker or OrbStack runtime by rerunning eden deploy.";
    case "EVE_UPDATE_RECORD_UNAVAILABLE":
      return "Re-run the last successful deploy generation, or destroy the exact target with eden destroy.";
    case "EVE_ORIGIN_UNAVAILABLE":
      return `Eden reads the account's workers.dev subdomain from the URL of a Worker of the account. Confirm the account with ${cfAuthCommand("whoami")} and that it has a workers.dev subdomain (Cloudflare dashboard, Workers & Pages), then retry.`;
    case "EVE_HOST_CONFIG_INVALID":
      return "Correct the value the message names, then rerun eden deploy.";
    case "EVE_PROJECT_ROOT_INVALID":
      return "Pass --project with an existing canonical project directory, not a symbolic link.";
    case "DEPLOY_INDETERMINATE":
      return "Check the deployment URL's /eve/v1/health and inspect the retained .eden evidence, then rerun eden deploy with the exact same --project, --env, and --name. Never switch names, delete resources by prefix, or delete .eden.";
    case "EVE_AFFINITY_REQUIRED":
      return "Install a World package declaring deploymentAffinity, then rerun eden deploy for the same target.";
    case "EVE_AFFINITY_LIMIT":
      return "Let the listed deployments finish their live sessions, runs, messages, and transfers, then rerun eden deploy for the same target.";
    case "EVE_AFFINITY_CONTROL_ACTIVATION_TIMEOUT":
      return "Check the existing deployment's health and connectivity, then rerun eden deploy for the same target after its deployment-control credential activates.";
    case "EVE_AFFINITY_DRAIN_UNPROVEN":
    case "EVE_AFFINITY_RETIRE_UNPROVEN":
      return "Check the authenticated World's deployment-control response and health, then rerun eden deploy for the same target. Retain .eden and the existing deployments.";
    case "EVE_DESTROY_FAILED":
      return "Inspect the retained .eden evidence and Cloudflare target state, then rerun eden destroy with the same --project, --env, and --name.";
    case "EVE_DESTROY_RECORD_UNPROVEN":
      return "Run eden destroy from the project you deployed, or pass that project with --project, using the exact --env and --name the deploy printed; its .eden folder holds the deployment record. If this target was never deployed from this project, there is nothing for Eden to destroy.";
    case "EVE_DESTROY_RECORD_MISMATCH":
      return "Rerun eden destroy with the exact --env and --name the deploy printed.";
    case "EVE_DESTROY_OWNERSHIP_UNPROVEN":
      return `Run ${cfAuthCommand("whoami")} and sign in to the account that owns this deployment if it names another. If the account is right, wait a minute and rerun eden destroy. If it still refuses, stop and read EVE_DESTROY_OWNERSHIP_UNPROVEN in docs/troubleshooting.md. Eden will not delete a different Worker that now uses this name.`;
    case "EVE_DESTROY_INDETERMINATE":
    case "EVE_DESTROY_ABSENCE_UNPROVEN":
      return "Wait a minute for Cloudflare to settle, then rerun eden destroy with the same --project, --env, and --name. Keep the .eden folder; never delete resources by name prefix.";
    case "EVE_DESTROY_IMAGES_RETAINED":
      return `Rerun eden destroy with the same --project, --env, and --name: it deletes what the registry still lists, verifies the registry, and clears the target's CURRENT pointer. A rerun that finds nothing left reports absent; nothing more is needed then. Deleting tags by hand with ${CF_COMMAND} containers images delete <repository:tag> removes no sha256: entry, so rerun eden destroy afterwards. An object with one of the three kept answers (refused-snapshot, refused-singleton-artifact, accepted-still-listed) is reported as EVE_REGISTRY_OBJECTS_KEPT and does not count here. Eden reads the registry's listing and each answer with direct requests to registry.cloudflare.com and never uses a proxy for them; if this machine cannot reach the registry directly, rerun eden destroy from one that can.`;
    case "EVE_DESTROY_POINTER_UNCLEARED":
      return "The Cloudflare resources are gone; only the local .eden/eve-deploy/targets/<env>-<name>/CURRENT pointer is left. Check that the .eden folder is writable, then rerun eden destroy with the same --project, --env, and --name.";
    case "EVE_EXECUTION_FAILED":
      return "Run eden preflight with the same --project, --env, and --name and resolve its failed checks before retrying.";
    default:
      return "Look up this code in docs/troubleshooting.md and resolve the reported cause before retrying the same command.";
  }
}

export const EVE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

const AWS_OPTIONS = `Options:
  --target aws         Your AWS account (see docs/aws.md)
  --project <path>     Eve project root (default: current directory)
  --env <environment>  preview or production (default: preview)
  --region <region>    AWS region (default: AWS_REGION, AWS_DEFAULT_REGION or the AWS config file; never a silent default)
  --profile <name>     AWS profile (default: environment or workload credentials)`;

const AWS_NAME_DERIVED = `  --name <name>        Exact target name (default: derived from package.json)`;
const AWS_NAME_REQUIRED = `  --name <name>        Required exact target name; the data commands never derive one`;

const AWS_FLAGS = `  --json               Print the machine-readable result object (default: human summary)
  --help               Show this help`;

const AWS_ENV_FILE = `  --env-file <path>    Required runtime environment file without WORKFLOW_POSTGRES_URL
                      Keep it outside the project. Eden refuses source hard links to it.`;

const AWS_USAGE: Readonly<Record<EveCliCommand, string>> = {
  preflight: `Usage: eden preflight --target aws --env-file <path> [--project <path>] [--env <preview|production>] [--name <name>] [--region <region>] [--profile <name>] [--json]

Build the Eve candidate, prove it boots, and check the AWS credentials, region and server state. Preflight makes no AWS writes.
It prints what a first deploy would cost before anything exists.

${AWS_OPTIONS}
${AWS_NAME_DERIVED}
${AWS_ENV_FILE}
${AWS_FLAGS}
`,
  deploy: `Usage: eden deploy --target aws --env-file <path> [--project <path>] [--env <preview|production>] [--name <name>] [--region <region>] [--profile <name>] [--domain <domain>] [--json]

Deploy the Eve project to one Lightsail server in your AWS account: $12/month, database included, HTTPS in front.
Deploy again to update; the agent is offline for a few seconds while the new version replaces the old one.
With --domain, the first run prints the server's address and the one DNS record to add; the same command resumes.

${AWS_OPTIONS}
${AWS_NAME_DERIVED}
${AWS_ENV_FILE}
  --domain <domain>    Public HTTPS name for the agent; remembered once set, so updates keep the address
                      (default: <ip>.sslip.io, for trying out only)
${AWS_FLAGS}
`,
  destroy: `Usage: eden destroy --target aws --name <name> --delete-data [--project <path>] [--env <preview|production>] [--region <region>] [--profile <name>] [--json]

Destroy the exact owned Lightsail server, its static IP and everything on its disk permanently.
Requires --delete-data. Manual snapshots, if any, are listed; they keep billing and are never deleted.

${AWS_OPTIONS}
${AWS_NAME_REQUIRED}
  --delete-data        Required consent: the server, its disk and its automatic snapshots are deleted permanently
${AWS_FLAGS}
`,
  backup: `Usage: eden backup --target aws --name <name> [--project <path>] [--env <preview|production>] [--region <region>] [--profile <name>] [--json]

Take one verified paired backup on the server: the database dump plus the session files.
The server keeps the newest three complete pairs.

${AWS_OPTIONS}
${AWS_NAME_REQUIRED}
${AWS_FLAGS}
`,
  restore: `Usage: eden restore --target aws --name <name> [--project <path>] [--env <preview|production>] [--region <region>] [--profile <name>] [--pair <pair>] [--json]

Restore one backup pair over the whole database and the session files. The agent is offline during the restore.
Default pair: the newest one whose version served healthily.
Brings back that pair's code and data, not its settings: the agent starts with the env file values of your latest deploy.

${AWS_OPTIONS}
${AWS_NAME_REQUIRED}
  --pair <pair>        The full backup pair path exactly as backup prints it (default: newest healthily served)
  --again              Restore a pair that was already restored: everything since that restore is discarded
${AWS_FLAGS}
`,
};

const EVE_COMMAND_USAGE: Readonly<Record<EveCliCommand, (docker: boolean) => string>> = {
  preflight: (docker) => `Usage: eden preflight [--project <path>] [--env <preview|production>] [--name <name>] [--env-file <path>] [--json]

Build and inspect an immutable local Eve candidate. Preflight publishes nothing.${docker ? "" : " With the Postgres World it runs the World's schema migration on the supplied database, so back the database up first."}

Options:
  --target <provider>  cloudflare, docker or aws (default: cloudflare)
  --project <path>     Eve project root (default: current directory)
  --env <environment>  preview or production target (default: preview)
  --name <name>        Exact target name (default: derived from the project's package.json; required for production)
  --env-file <path>    ${docker ? "Required runtime environment file" : "Optional opaque runtime environment file"}
                      Keep it outside the project. Eden refuses source hard links to it.
  --json               Print the machine-readable result object (default: human summary)
  --help               Show this help
`,
  deploy: (docker) => `Usage: eden deploy [--project <path>] [--env <preview|production>] [--name <name>] [--env-file <path>] [--json]

Deploy the selected Eve project to one exact target after host checks pass.${docker ? `
Deploy again to replace the owned container and keep its loopback origin and conversation volume.
A project that selects Eve's DockerSandbox also needs --allow-docker-socket on every deploy.`
  : " When the exact target already exists and Eden's immutable record proves it owns it, deploy updates the Worker in place and keeps Durable Object data; a target Eden cannot prove it owns still fails the conflict check."}

Options:
  --target <provider>  cloudflare, docker or aws (default: cloudflare)
  --project <path>     Eve project root (default: current directory)
  --env <environment>  preview or production target (default: preview)
  --name <name>        Exact target name (default: derived from the project's package.json; required for production)
  --env-file <path>    ${docker ? "Required runtime environment file" : "Optional opaque runtime environment file"}
                      Keep it outside the project. Eden refuses source hard links to it.${docker ? `
  --allow-docker-socket  For DockerSandbox: ${DOCKER_SOCKET_RISK}` : ""}
  --json               Print the machine-readable result object (default: human summary)
  --help               Show this help
${docker ? "" : `
When an update removes a superseded version and Cloudflare's registry still
lists some of its objects, deploy adds the warning EVE_REGISTRY_OBJECTS_KEPT.
With --json the result then lists it in warnings and adds registryObjectsKept:
one { ref, class } per object, where class is the registry's answer
(refused-snapshot, refused-singleton-artifact, or accepted-still-listed).

Each pushed image gets a tag of its own. A same-version update deletes the
image it replaced by its tag after promotion. When that delete cannot be
shown, deploy still succeeds and adds the warning
EVE_SUPERSEDED_IMAGE_NOT_DELETED; destroy tries to remove the image later.
`}`,
  destroy: (docker) => `Usage: eden destroy --name <name> [--project <path>] [--env <preview|production>]${docker ? " [--delete-data]" : ""} [--json]

Destroy only the exact owned Eve target after ownership verification.${docker ? `
Docker removes the owned conversation volume and leaves the supplied Postgres database alone.
A DockerSandbox target also needs --delete-data: its sandbox containers and templates hold the agent's files.
A template that a container Eden did not make still uses is kept and named.` : ""}

With --json, check ok and the exit code as well as any proved result.

Options:
  --target <provider>  cloudflare, docker or aws (default: cloudflare)
  --name <name>        Required exact target name
  --project <path>     Eve project root (default: current directory)
  --env <environment>  preview or production target (default: preview)${docker ? `
  --delete-data        For DockerSandbox targets, required: delete the sandbox containers and their files` : ""}
  --json               Print the machine-readable result object (default: human summary)
  --help               Show this help
${docker ? "" : `
Destroy deletes everything Cloudflare's registry lists for the target. The
registry keeps some objects: it refuses to delete container snapshots and
its own chain artifacts, and it can accept the delete of a manifest and
still list it. When those are all that is left, destroy succeeds with
the warning EVE_REGISTRY_OBJECTS_KEPT. With --json the result then adds
warnings and registryObjectsKept: one { ref, class } per object, where class
is the registry's answer (refused-snapshot, refused-singleton-artifact, or
accepted-still-listed).
`}`,
  backup: () => `Usage: eden backup --target aws --name <name> [--json]

Backup is supported only with --target aws. Run eden backup --target aws --help for its options.
`,
  restore: () => `Usage: eden restore --target aws --name <name> [--json]

Restore is supported only with --target aws. Run eden restore --target aws --help for its options.
`
};

function eveError(
  code: string,
  message: string,
  source?: string,
): EveCliError {
  return new EveCliError({
    code,
    message,
    ...(source === undefined ? {} : { source }),
  });
}

function parseOptionValue(
  args: readonly string[],
  index: number,
  option: string,
): { readonly value: string; readonly nextIndex: number } {
  const value = args[index + 1];
  if (
    value === undefined ||
    value.length === 0 ||
    value.startsWith("-")
  ) {
    throw eveError(
      "EVE_OPTION_VALUE_MISSING",
      `The ${option} option requires a value.`,
    );
  }
  return { value, nextIndex: index + 1 };
}

function parseProjectValue(value: string): string {
  if (value.length === 0) {
    throw eveError(
      "EVE_PROJECT_INVALID",
      "The --project option requires a non-empty path.",
    );
  }
  return value;
}

function parseEnvironmentValue(value: string): EveCliEnvironment {
  if (value === "preview" || value === "production") return value;
  throw eveError(
    "EVE_ENV_INVALID",
    "The --env option must be preview or production.",
  );
}

function parseNameValue(value: string): string {
  if (!EVE_NAME_PATTERN.test(value)) {
    throw eveError(
      "EVE_NAME_INVALID",
      "The --name option must be a lowercase alphanumeric target name with optional dashes.",
    );
  }
  return value;
}

function parseEnvFileValue(value: string): string {
  if (value.length === 0) {
    throw eveError(
      "EVE_ENV_FILE_INVALID",
      "The --env-file option requires a non-empty path.",
    );
  }
  return value;
}

function parseCommand(
  value: string | undefined,
): EveCliCommand {
  if (
    value === "preflight" ||
    value === "deploy" ||
    value === "destroy" ||
    value === "backup" ||
    value === "restore"
  ) {
    return value;
  }
  throw eveError(
    "EVE_COMMAND_UNKNOWN",
    `Unknown Eve command "${value ?? ""}".`,
  );
}


const TELEMETRY_HELP = `
Environment:
  EDEN_TELEMETRY=0     Send no anonymous usage event (also false or off)
  DO_NOT_TRACK=1       Same as EDEN_TELEMETRY=0
  EDEN_TELEMETRY_URL   Send the event to this endpoint instead
`;

export function eveHelpText(scope: EveCliHelp["scope"], target?: EveCliTarget): string {
  const usage = target === "aws" ? AWS_USAGE[scope] : EVE_COMMAND_USAGE[scope](target === "docker");
  return `${usage.trimEnd()}\n${TELEMETRY_HELP.trimEnd()}`;
}

export function parseEveArguments(
  args: readonly string[],
): ParsedEveInvocation {
  const command = parseCommand(args[0]);
  if (
    args.length === 2 &&
    (args[1] === "--help" || args[1] === "-h")
  ) {
    return { kind: "help", scope: command };
  }


  let projectRoot: string | undefined;
  let environment: EveCliEnvironment | undefined;
  let target: EveCliTarget | undefined;
  let name: string | undefined;
  let envFile: string | undefined;
  let domain: string | undefined;
  let region: string | undefined;
  let profile: string | undefined;
  let deleteData = false;
  let allowDockerSocket = false;
  let pair: string | undefined;
  let again = false;
  let help = false;
  let json = false;

  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === undefined) {
      throw eveError(
        "EVE_ARGUMENT_UNKNOWN",
        "The Eve command contains an invalid argument.",
      );
    }
    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }
    if (argument === "--target" || argument.startsWith("--target=")) {
      if (target !== undefined) {
        throw eveError("EVE_TARGET_REPEATED", "The --target option may be supplied only once.");
      }
      const { value, nextIndex } = argument === "--target"
        ? parseOptionValue(args, index, "--target")
        : { value: argument.slice("--target=".length), nextIndex: index };
      if (value !== "cloudflare" && value !== "docker" && value !== "aws") {
        throw eveError("EVE_TARGET_INVALID", "The --target option must be cloudflare, docker or aws.");
      }
      target = value;
      index = nextIndex;
      continue;
    }
    if (argument === "--project") {
      if (projectRoot !== undefined) {
        throw eveError(
          "EVE_PROJECT_REPEATED",
          "The --project option may be supplied only once.",
        );
      }
      const parsed = parseOptionValue(args, index, "--project");
      projectRoot = parseProjectValue(parsed.value);
      index = parsed.nextIndex;
      continue;
    }
    if (argument.startsWith("--project=")) {
      if (projectRoot !== undefined) {
        throw eveError(
          "EVE_PROJECT_REPEATED",
          "The --project option may be supplied only once.",
        );
      }
      projectRoot = parseProjectValue(argument.slice("--project=".length));
      continue;
    }
    if (argument === "--env") {
      if (environment !== undefined) {
        throw eveError(
          "EVE_ENV_REPEATED",
          "The --env option may be supplied only once.",
        );
      }
      const parsed = parseOptionValue(args, index, "--env");
      environment = parseEnvironmentValue(parsed.value);
      index = parsed.nextIndex;
      continue;
    }
    if (argument.startsWith("--env=")) {
      if (environment !== undefined) {
        throw eveError(
          "EVE_ENV_REPEATED",
          "The --env option may be supplied only once.",
        );
      }
      environment = parseEnvironmentValue(argument.slice("--env=".length));
      continue;
    }
    if (argument === "--name") {
      if (name !== undefined) {
        throw eveError(
          "EVE_NAME_REPEATED",
          "The --name option may be supplied only once.",
        );
      }
      const parsed = parseOptionValue(args, index, "--name");
      name = parseNameValue(parsed.value);
      index = parsed.nextIndex;
      continue;
    }
    if (argument.startsWith("--name=")) {
      if (name !== undefined) {
        throw eveError(
          "EVE_NAME_REPEATED",
          "The --name option may be supplied only once.",
        );
      }
      name = parseNameValue(argument.slice("--name=".length));
      continue;
    }
    if (argument === "--env-file") {
      if (command !== "preflight" && command !== "deploy") {
        throw eveError(
          "EVE_ENV_FILE_UNSUPPORTED",
          "The --env-file option is supported only by eden preflight and eden deploy.",
        );
      }
      if (envFile !== undefined) {
        throw eveError(
          "EVE_ENV_FILE_REPEATED",
          "The --env-file option may be supplied only once.",
        );
      }
      const parsed = parseOptionValue(args, index, "--env-file");
      envFile = parseEnvFileValue(parsed.value);
      index = parsed.nextIndex;
      continue;
    }
    if (argument.startsWith("--env-file=")) {
      if (command !== "preflight" && command !== "deploy") {
        throw eveError(
          "EVE_ENV_FILE_UNSUPPORTED",
          "The --env-file option is supported only by eden preflight and eden deploy.",
        );
      }
      if (envFile !== undefined) {
        throw eveError(
          "EVE_ENV_FILE_REPEATED",
          "The --env-file option may be supplied only once.",
        );
      }
      envFile = parseEnvFileValue(argument.slice("--env-file=".length));
      continue;
    }
    if (argument === "--domain") {
      if (domain !== undefined) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --domain option may be supplied only once.");
      }
      const parsed = parseOptionValue(args, index, "--domain");
      domain = parsed.value;
      index = parsed.nextIndex;
      continue;
    }
    if (argument.startsWith("--domain=")) {
      if (domain !== undefined) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --domain option may be supplied only once.");
      }
      domain = argument.slice("--domain=".length);
      continue;
    }
    if (argument === "--region") {
      if (region !== undefined) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --region option may be supplied only once.");
      }
      const parsed = parseOptionValue(args, index, "--region");
      region = parsed.value;
      index = parsed.nextIndex;
      continue;
    }
    if (argument.startsWith("--region=")) {
      if (region !== undefined) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --region option may be supplied only once.");
      }
      region = argument.slice("--region=".length);
      continue;
    }
    if (argument === "--profile") {
      if (profile !== undefined) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --profile option may be supplied only once.");
      }
      const parsed = parseOptionValue(args, index, "--profile");
      profile = parsed.value;
      index = parsed.nextIndex;
      continue;
    }
    if (argument.startsWith("--profile=")) {
      if (profile !== undefined) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --profile option may be supplied only once.");
      }
      profile = argument.slice("--profile=".length);
      continue;
    }
    if (argument === "--delete-data") {
      deleteData = true;
      continue;
    }
    if (argument === "--allow-docker-socket") {
      allowDockerSocket = true;
      continue;
    }
    if (argument === "--pair") {
      if (pair !== undefined) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --pair option may be supplied only once.");
      }
      const parsed = parseOptionValue(args, index, "--pair");
      pair = parsed.value;
      index = parsed.nextIndex;
      continue;
    }
    if (argument.startsWith("--pair=")) {
      if (pair !== undefined) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --pair option may be supplied only once.");
      }
      pair = argument.slice("--pair=".length);
      continue;
    }
    if (argument === "--again") {
      if (again) {
        throw eveError("EVE_OPTION_UNKNOWN", "The --again option may be supplied only once.");
      }
      again = true;
      continue;
    }
    if (argument === "--json") {
      json = true;
      continue;
    }

    if (argument.startsWith("-")) {
      throw eveError(
        "EVE_OPTION_UNKNOWN",
        `Unknown option ${argument.split("=")[0] ?? argument}.`,
      );
    }
    throw eveError(
      "EVE_ARGUMENT_UNKNOWN",
      "The Eve command does not accept positional arguments.",
    );
  }

  if (help) {
    return { kind: "help", scope: command, ...(target === "docker" || target === "aws" ? { target } : {}) };
  }
  const resolvedEnvironment = environment ?? "preview";
  const resolvedProjectRoot = projectRoot ?? ".";
  if (
    name === undefined &&
    (command !== "preflight" && command !== "deploy" || resolvedEnvironment === "production")
  ) {
    throw eveError(
      "EVE_NAME_REQUIRED",
      "An explicit --name is required for destroy, backup, restore and for production targets.",
    );
  }
  // The small-server AWS target owns backup and restore; the other targets never accept them or its options.
  if ((command === "backup" || command === "restore") && target !== "aws") {
    throw eveError(
      "EVE_TARGET_INVALID",
      `eden ${command} is supported only with --target aws.`,
    );
  }
  const awsOnly = target === "aws";
  if (!awsOnly) {
    const misused = [
      domain !== undefined ? "--domain" : undefined,
      region !== undefined ? "--region" : undefined,
      profile !== undefined ? "--profile" : undefined,
      deleteData && target !== "docker" ? "--delete-data" : undefined,
      pair !== undefined ? "--pair" : undefined,
      again ? "--again" : undefined,
    ].filter((option) => option !== undefined);
    if (misused.length > 0) {
      throw eveError(
        "EVE_OPTION_UNKNOWN",
        `The ${misused.join(" and ")} option is supported only with --target aws.`,
      );
    }
  }
  if (allowDockerSocket && (target !== "docker" || command !== "deploy")) {
    throw eveError("EVE_OPTION_UNKNOWN", "The --allow-docker-socket option is supported only by eden deploy --target docker.");
  }
  if (deleteData && command !== "destroy") {
    throw eveError("EVE_OPTION_UNKNOWN", "The --delete-data option is supported only by eden destroy.");
  }
  if (pair !== undefined && command !== "restore") {
    throw eveError("EVE_OPTION_UNKNOWN", "The --pair option is supported only by eden restore.");
  }
  if (again && command !== "restore") {
    throw eveError("EVE_OPTION_UNKNOWN", "The --again option is supported only by eden restore.");
  }
  if (domain !== undefined && command !== "deploy") {
    throw eveError("EVE_OPTION_UNKNOWN", "The --domain option is supported only by eden deploy.");
  }

  return {
    kind: "invocation",
    command,
    projectRoot: resolvedProjectRoot,
    environment: resolvedEnvironment,
    ...(target === undefined ? {} : { target }),
    ...(name === undefined ? {} : { name }),
    ...(envFile === undefined ? {} : { envFile }),
    ...(domain === undefined ? {} : { domain }),
    ...(region === undefined ? {} : { region }),
    ...(profile === undefined ? {} : { profile }),
    ...(deleteData ? { deleteData: true } : {}),
    ...(allowDockerSocket ? { allowDockerSocket: true } : {}),
    ...(pair === undefined ? {} : { pair }),
    ...(again ? { again: true } : {}),
    ...(json ? { json: true } : {}),
  };
}

const WORKER_NAME_LIMIT = 63;

/**
 * Derive a stable, collision-safe Cloudflare Worker name from a raw package
 * name. The sanitized slug is combined with a short digest of the raw name so
 * distinct package names that collide after sanitization stay distinct. The
 * result is deterministic across runs and always satisfies EVE_NAME_PATTERN.
 */
export function deriveEveTargetName(rawPackageName: string): string {
  const slug = rawPackageName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (slug.length === 0) {
    throw eveError(
      "EVE_NAME_DERIVATION_FAILED",
      "A target name could not be derived from the project package.json; pass an explicit --name.",
    );
  }
  const digest = createHash("sha256")
    .update(rawPackageName, "utf8")
    .digest("hex")
    .slice(0, 8);
  const stem = slug
    .slice(0, WORKER_NAME_LIMIT - digest.length - 1)
    .replace(/-+$/u, "");
  return `${stem}-${digest}`;
}

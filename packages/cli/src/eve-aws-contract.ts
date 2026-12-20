import { createHash } from "node:crypto";

import type { EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import { EVE_NAME_PATTERN, EveCliError, type EveCliDiagnostic, type EveCliEnvironment, type EveCliExecutionRequest } from "./eve.js";

export const AWS_SESSIONS_PATH = "/workspace/.eve/sandbox-cache/just-bash/sessions";
export const AWS_DIGEST = /^sha256:[a-f0-9]{64}$/u;
export const AWS_UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
export const AWS_PROJECT_ID = /^[a-f0-9]{64}$/u;
export const AWS_ROLE_ID = /^AROA[A-Z0-9]{12,32}$/u;
export const AWS_GENERATION_ID = /^aws-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
export const AWS_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
export const AWS_POSTGRES_ENV_OVERRIDES = /^(?:PG(?:HOST(?:ADDR)?|PORT|DATABASE|USER|PASS(?:WORD|FILE)|SERVICE(?:FILE)?|SSL.*|OPTIONS|REPLICATION|BINARY|CLIENT_ENCODING|APPNAME|CONNECT_TIMEOUT)|NODE_PG_FORCE_NATIVE)$/u;
export const AWS_FENCE_REFUSED_ENV_KEYS = Object.freeze([
  "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "SSL_CERT_FILE", "SSL_CERT_DIR",
] as const);

const REMEDIATIONS = {
  EVE_AWS_ACCESS_FAILED: "Restore the selected AWS credentials and local Docker access, then rerun preflight.",
  EVE_AWS_CERTIFICATE_UNSUPPORTED: "Request a public Amazon-issued ACM certificate for the configured hostname in the selected account and region, set certificateArn to that ARN, then rerun eden preflight --target aws.",
  EVE_AWS_CONFIG_INVALID: "Correct the named field in the nonsecret AWS config and retry.",
  EVE_AWS_CREDENTIALS_IN_PROJECT: "Move the named AWS credential, config, web-identity or token-cache file out of the project, point the named variable or profile setting at its new path, then rerun the same command.",
  EVE_AWS_CREDENTIALS_UNREADABLE: "Make the named AWS credential file exist as a readable regular file, or point the named variable or profile setting at a readable file, then rerun the same command.",
  EVE_AWS_CREATE_ROLLED_BACK: "The rolled-back first stack was deleted under its ownership proof. Delete the retained resources the AWS-RETAINED diagnostics name when they hold the next deploy's names, then run eden deploy --target aws with the same AWS config and selectors to create it again.",
  EVE_AWS_UPDATE_ROLLED_BACK: "The stack is back on its previous committed template. Run eden deploy --target aws with the same AWS config and selectors to deploy again, or eden destroy --target aws to remove it.",
  EVE_AWS_DATABASE_SHARED: "Give this target its own database or stop the independently proved other target before retrying.",
  EVE_AWS_DATA_RETAINED: "Review the listed file systems, logs and external resources; remove them separately only if no longer needed.",
  EVE_AWS_DNS_PENDING: "Set the returned DNS-only CNAME and verify the hostname.",
  EVE_AWS_DRIFT: "Restore the recorded resource configuration or reconcile the listed native IDs before retrying.",
  EVE_AWS_FENCE_FAILED: "Keep the service down. Check the named fence failure, then run deploy to reconcile or destroy with the same AWS config and selectors.",
  EVE_AWS_FOREIGN_OCCUPANT: "Inspect the named resource and its owner before deploying again. Eden neither lists it as retained nor deletes it; it stays with whoever owns it.",
  EVE_AWS_FENCE_LOST: "Keep the service down. EDEN_AWS_FENCE_LOST means the wrapper lost proof after acquiring the lock. " +
    "Check the named ECS task and use the direct Postgres endpoint; a transaction pooler can move the holder to a different session. " +
    "A direct retry can report EDEN_AWS_FENCE_BUSY until the pooler closes the old lock-holding session. " +
    "Wait for its configured server lifetime or arrange a safe pooler restart. Do not steal the lock. " +
    "Run deploy to reconcile or destroy with the same AWS config and selectors.",
  EVE_AWS_FENCE_REFUSED: "Keep the service down. In the named ECS task's wrapper log, " +
    "EDEN_AWS_FENCE_ENV <name> means a Node.js, trust store or loader variable was refused (encoded name only); " +
    "EDEN_AWS_FENCE_CONFIG means the wrapper rejected its task mode, platform, Postgres configuration or installed packages; " +
    "EDEN_AWS_FENCE_INIT means the wrapper could not prove task init reaps; " +
    "EDEN_AWS_FENCE_CONNECT means the database session could not be established or verified before locking; " +
    "EDEN_AWS_FENCE_KEEPALIVE means the connected session's setup or required keepalives could not be verified; " +
    "EDEN_AWS_FENCE_POOLED means the wrapper found a reused or unproved session before locking; use the direct Postgres endpoint; " +
    "EDEN_AWS_FENCE_BUSY means another session held the lock on the last check before the deadline. " +
    "A transaction pooler can end a holder with EDEN_AWS_FENCE_LOST and leave a direct retry BUSY until it closes the old session. " +
    "Wait for its configured server lifetime or arrange a safe pooler restart. " +
    "Correct the indicated problem. Do not steal the lock. Run deploy to reconcile or destroy with the same AWS config and selectors.",
  EVE_AWS_IMAGE_TOO_LARGE: "Reduce the image's uncached layer data, for example by removing large files from the project or its dependencies, then rerun eden deploy --target aws with the same AWS config and selectors.",
  EVE_AWS_NETWORK_INVALID: "Correct the VPC, public subnets, client security group or issued certificate, then rerun preflight.",
  EVE_AWS_OWNERSHIP_UNPROVEN: "Keep the AWS journal. Use the exact-resource checks in docs/troubleshooting.md to reconcile before retrying.",
  EVE_AWS_RECEIPT_CORRUPT: "Preserve the corrupt AWS journal file: rename it with a leading dot inside its receipts directory, or copy it outside the project and delete the original. Then rerun eden deploy --target aws or eden destroy --target aws with the same AWS config and selectors: the newest mutation is re-proved from AWS reads and its receipt is rewritten. Read docs/troubleshooting.md before removing anything else.",
  EVE_AWS_RETAINED_INCOMPLETE: "Restore read access to the abandoned attempt's account, region and services, then rerun the same command: the retained storage it could not read is listed from fresh reads instead of the journal.",
  EVE_AWS_PUBLIC_ACCESS_BLOCKED: "Eden never changes VPC Block Public Access or its exclusions. The account owner decides: turn the region's block off, " +
    "or add an allow-bidirectional exclusion for the configured VPC or both subnets, or choose subnets that already have one. " +
    "Wait for any pending update to finish, then rerun eden preflight --target aws with the same AWS config and selectors.",
  EVE_AWS_POSTGRES_UNAVAILABLE: "Supply a direct TLS Postgres endpoint reachable from both task subnets, then deploy again.",
  EVE_AWS_SCOPE_MISMATCH: "Select the recorded AWS account, region and role before retrying.",
  EVE_AWS_WORLD_REQUIRED: "Configure compiled @workflow/world-postgres paired with Eve and rerun preflight.",
} as const;

export type AwsCode = keyof typeof REMEDIATIONS;

export const AWS_CHECK = {
  access: "AWS-ACCESS",
  world: "AWS-WORLD",
  network: "AWS-NETWORK",
  ownership: "AWS-OWNERSHIP",
  fence: "AWS-FENCE",
  serving: "AWS-SERVING",
  image: "AWS-IMAGE",
} as const;

export function awsFailure(code: AwsCode, message: string, diagnostics?: readonly EveCliDiagnostic[]): EveCliError {
  return new EveCliError({ code, message, source: "aws", remediation: REMEDIATIONS[code], ...(diagnostics === undefined ? {} : { diagnostics }) });
}

export function awsWithCleanupFailure(error: EveCliError | undefined, cleanup: EveCliError): EveCliError {
  return error === undefined ? cleanup : new EveCliError({
    code: error.code, message: error.message, remediation: error.remediation, source: error.source ?? "aws",
    diagnostics: [...error.diagnostics, { code: cleanup.code, source: "aws", message: `${cleanup.message} ${cleanup.remediation}` }],
  });
}

export function awsWarning(
  id: "EVE_AWS_DNS_PENDING" | "EVE_AWS_DATA_RETAINED" | "EVE_AWS_FOREIGN_OCCUPANT" | "EVE_AWS_RETAINED_INCOMPLETE",
  message: string,
): EvePreflightWarning {
  return { id, message, remediation: REMEDIATIONS[id] };
}

export type AwsSelector = Pick<EveCliExecutionRequest, "projectRoot" | "environment" | "name">;

export interface AwsTargetIdentity extends Omit<AwsSelector, "projectRoot"> {
  readonly projectId: string;
  readonly instance: string;
}

export interface AwsHarnessTags {
  readonly runId: string;
  readonly expiresAt: string;
}

export interface AwsHarnessOptions {
  readonly harnessTags?: AwsHarnessTags;
}

export function validateAwsHarnessOptions({ harnessTags }: AwsHarnessOptions): void {
  if (harnessTags === undefined) return;
  if (harnessTags === null || typeof harnessTags !== "object" || typeof harnessTags.runId !== "string" ||
      typeof harnessTags.expiresAt !== "string") {
    throw awsFailure("EVE_AWS_CONFIG_INVALID", "The internal AWS harness requires a run UUID and canonical UTC expiry.");
  }
  const expires = Date.parse(harnessTags.expiresAt);
  if (Object.keys(harnessTags).length !== 2 || !AWS_UUID.test(harnessTags.runId) ||
      !Number.isFinite(expires) || new Date(expires).toISOString() !== harnessTags.expiresAt) {
    throw awsFailure("EVE_AWS_CONFIG_INVALID", "The internal AWS harness requires a run UUID and canonical UTC expiry.");
  }
}

export function assertAwsSelector({ environment, name }: Pick<AwsSelector, "environment" | "name">): void {
  if ((environment !== "preview" && environment !== "production") || !EVE_NAME_PATTERN.test(name)) {
    throw awsFailure("EVE_AWS_CONFIG_INVALID", "The AWS target needs a valid environment and name.");
  }
}

export function awsProjectId(projectRoot: string): string {
  return createHash("sha256").update(projectRoot).digest("hex");
}

export function awsStackName(selector: Pick<AwsSelector, "environment" | "name">): string {
  assertAwsSelector(selector);
  return `eden-${awsProjectId(`${selector.environment}\n${selector.name}`).slice(0, 24)}`;
}

export function awsResourceNames(selector: Pick<AwsTargetIdentity, "environment" | "name" | "instance">) {
  const stem = awsStackName(selector);
  if (!AWS_UUID.test(selector.instance)) throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The AWS resource names need an exact target instance.");
  const birth = `${stem}-${selector.instance}`;
  return {
    stack: stem,
    repository: stem,
    cluster: birth,
    service: birth,
    loadBalancer: stem,
    targetGroup: stem,
    executionRole: `${stem}-execution`,
    taskRole: `${stem}-task`,
    logGroup: `/eden/aws/${stem}/${selector.instance}`,
    secret: `eden/aws/${stem}`,
    serviceFamily: `${birth}-service`,
    connectivityFamily: `${birth}-connectivity`,
    migrationFamily: `${birth}-migration`,
    albSecurityGroup: `${stem}-alb`,
    taskSecurityGroup: `${stem}-task`,
    efsSecurityGroup: `${stem}-efs`,
  };
}

export function awsIdentityTags(identity: AwsTargetIdentity): Readonly<Record<string, string>> {
  assertAwsSelector(identity);
  if (!AWS_PROJECT_ID.test(identity.projectId) || !AWS_UUID.test(identity.instance)) {
    throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The AWS target identity is not a project digest and target UUID.");
  }
  return {
    "dev.eden.manager": "eden",
    "dev.eden.schema": "1",
    "dev.eden.provider": "aws",
    "dev.eden.project": identity.projectId,
    "dev.eden.environment": identity.environment,
    "dev.eden.name": identity.name,
    "dev.eden.instance": identity.instance,
  };
}

export function awsTags(
  identity: AwsTargetIdentity,
  role: string,
  release?: string,
  harnessTags?: AwsHarnessTags,
): Readonly<Record<string, string>> {
  if (!/^[a-z]+(?:-[a-z]+)*$/u.test(role) || (release !== undefined && !AWS_GENERATION_ID.test(release))) {
    throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The AWS resource role or release identifier is invalid.");
  }
  validateAwsHarnessOptions(harnessTags === undefined ? {} : { harnessTags });
  return {
    ...awsIdentityTags(identity),
    "dev.eden.role": role,
    ...(release === undefined ? {} : { "dev.eden.release": release }),
    ...(harnessTags === undefined ? {} : {
      "dev.eden.harness.manager": "eden-aws-live",
      "dev.eden.harness.run": harnessTags.runId,
      "dev.eden.harness.expires": harnessTags.expiresAt,
    }),
  };
}

export interface AwsCandidateSummary {
  readonly generationId: string;
  readonly sourceDigest: string;
  readonly outputDigest: string;
  readonly imageDigest?: string;
}

export interface AwsDeployment {
  readonly status: "deployed";
  readonly origin: string;
  readonly dns: {
    readonly status: "verified" | "pending";
    readonly record: { readonly name: string; readonly type: "CNAME"; readonly value: string };
  };
  readonly stackId: string;
  readonly taskDefinitionArn: string;
  readonly taskArn: string;
  readonly imageDigest: string;
}

export interface AwsRetainedItem {
  readonly id: string;
  readonly reason: string;
  /** For a retained file system or log group: its creation time as AWS reported it, in ISO 8601 UTC. */
  readonly createdAt?: string;
}

interface AwsResultBase {
  readonly target: "aws";
  readonly checks: readonly EvePreflightCheck[];
  readonly warnings: readonly EvePreflightWarning[];
}

interface AwsRefusal {
  readonly ok: false;
  readonly environment: EveCliEnvironment | null;
  readonly name: string | null;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly remediation: string;
    readonly source: string;
    readonly diagnostics: readonly EveCliDiagnostic[];
  };
}

interface AwsSuccess {
  readonly ok: true;
  readonly environment: EveCliEnvironment;
  readonly name: string;
}

export type AwsCommandResult = AwsResultBase & (
  | ({ readonly command: "eden preflight"; readonly candidate: AwsCandidateSummary } & AwsSuccess)
  | ({ readonly command: "eden deploy"; readonly candidate: AwsCandidateSummary; readonly deployment: AwsDeployment; readonly retained: readonly AwsRetainedItem[] } & AwsSuccess)
  | ({ readonly command: "eden destroy"; readonly status: "destroyed" | "absent"; readonly retained: readonly AwsRetainedItem[] } & AwsSuccess)
  | ({ readonly command: "eden preflight"; readonly candidate: AwsCandidateSummary | null } & AwsRefusal)
  | ({ readonly command: "eden deploy"; readonly candidate: AwsCandidateSummary | null } & (
    { readonly deployment?: never; readonly retained?: never } |
    { readonly deployment: AwsDeployment; readonly retained: readonly AwsRetainedItem[] }
  ) & AwsRefusal)
  | ({ readonly command: "eden destroy"; readonly status: "failed" | "indeterminate" | "destroyed" | "absent"; readonly retained: readonly AwsRetainedItem[] } & AwsRefusal)
);

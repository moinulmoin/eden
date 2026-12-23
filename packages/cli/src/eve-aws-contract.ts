import { EveCliError, type EveCliDiagnostic, type EveCliExecutionRequest } from "./eve.js";

const REMEDIATIONS = {
  EVE_AWS_CREDENTIALS_IN_PROJECT: "Move the named AWS credential, config, web-identity or token-cache file out of the project, point the named variable or profile setting at its new path, then rerun the same command.",
  EVE_AWS_CREDENTIALS_UNREADABLE: "Make the named AWS credential file exist as a readable regular file, or point the named variable or profile setting at a readable file, then rerun the same command.",
  EVE_AWS_OWNERSHIP_UNPROVEN: "Keep the AWS target state. Use the exact-resource checks in docs/troubleshooting.md, then retry the same command.",
  EVE_AWS_SCOPE_MISMATCH: "Select the recorded AWS account and region before retrying.",

  // The Lightsail small-server slice. Codes of one target family never overlap; these belong to eve-lightsail-*.
  // The small-server wiring. EVE_AWS_LEGACY_TARGET covers both the --aws-config flag and a project's retired
  // Fargate state: the refusal fires before anything is built or created, because missing local files do not
  // prove nothing is billing.
  EVE_AWS_LEGACY_TARGET: "The Fargate AWS target is retired and its resources may still be billing. Manage or destroy them with the last version that supports them: npx @moinulmoin/eden@0.18.0 destroy --target aws --aws-config <path-to-your-aws-config> --project . --env preview --name <name> (its own arguments, not this command's), documented at https://github.com/moinulmoin/eden/blob/v0.18.0/docs/aws.md.",
  EVE_AWS_REGION_MISSING: "Pass --region <region>, set AWS_REGION, or set region in the AWS config file for the selected profile, then rerun the same command.",
  EVE_LS_ACCESS_DENIED: "Grant the named Lightsail action to the selected AWS identity as the deploy policy in docs/aws-policy/lightsail.json documents it, then run the same command again.",
  EVE_LS_ACCESS_FAILED: "Restore the selected AWS credentials, then run the same command again.",
  EVE_LS_CALLER_IPV4_UNKNOWN: "The command opens SSH for the caller's own IPv4 only and never widens it. Set a network path with public IPv4 and run the same command again.",
  EVE_LS_CANDIDATE_UNRESOLVED: "A resource with the recorded unique name exists but Eden cannot prove it is the one it created. Do not delete it: it may be billing. Inspect the named candidate in the Lightsail console, remove it by hand only when it is not needed, then run the same command again.",
  EVE_LS_CONFIG_INVALID: "Correct the named value and run the same command again.",
  EVE_LS_DELETE_DATA_REQUIRED: "Destroy removes the server and everything on it permanently. Rerun the same command with --delete-data.",
  EVE_LS_FIREWALL_UNPROVEN: "The command could not prove the instance firewall matches the intended set. Port 22 may still be open: close it in the Lightsail console (instance, Networking) or run the same command again, which repairs the whole set.",
  EVE_LS_OWNERSHIP_UNPROVEN: "Keep the target state. Use the exact resource names and ARNs it records to inspect the account in the Lightsail console, then retry the same command.",
  EVE_LS_REFUSED: "AWS refused the operation the diagnostic names; it is permanent, not a lost reply. Correct the cause it names and run the same command again.",
  EVE_LS_SCOPE_MISMATCH: "Select the recorded AWS account and region before retrying.",
  EVE_LS_SERVER_GONE: "The recorded server no longer exists in the account. Run eden destroy with the same selectors to remove what remains, or deploy again for a fresh server.",
  EVE_LS_SERVER_STOPPED: "The server exists but is not running. Start it in the Lightsail console, then run the same command again.",
  EVE_LS_SESSION_FAILED: "The SSH session to the server could not be established or verified. Run the same command again; it fetches fresh credentials. If it keeps failing, check the instance in the Lightsail console.",
  EVE_LS_STATE_INVALID: "The Lightsail target state file is not one Eden wrote. Inspect .eden/eve-deploy/providers/lightsail/targets; restore it or remove it only when the live resources are gone, then retry.",
} as const;

export type AwsCode = keyof typeof REMEDIATIONS;

export function awsFailure(code: AwsCode, message: string, diagnostics?: readonly EveCliDiagnostic[]): EveCliError {
  return new EveCliError({ code, message, source: "aws", remediation: REMEDIATIONS[code], ...(diagnostics === undefined ? {} : { diagnostics }) });
}

export function awsWithCleanupFailure(error: EveCliError | undefined, cleanup: EveCliError): EveCliError {
  return error === undefined ? cleanup : new EveCliError({
    code: error.code, message: error.message, remediation: error.remediation, source: error.source ?? "aws",
    diagnostics: [...error.diagnostics, { code: cleanup.code, source: "aws", message: `${cleanup.message} ${cleanup.remediation}` }],
  });
}

export type AwsSelector = Pick<EveCliExecutionRequest, "projectRoot" | "environment" | "name">;

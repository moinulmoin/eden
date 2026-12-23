import { parseKnownFiles } from "@smithy/core/config";

import { awsFailure } from "./eve-aws-contract.js";
import {
  LS_PROFILE_PATTERN, LS_REGION_PATTERN, validateLightsailConfig, type EveLightsailConfig,
} from "./eve-lightsail-contract.js";
import {
  assertLightsailAmbientClean, lightsailClientConfig, loadLightsailCredentials, verifyLightsailCaller,
} from "./eve-lightsail-sdk.js";
import { EveCliError } from "./eve.js";

// Resolve the one AWS selection for a command, without a config file: the profile comes from --profile or no
// profile at all (the environment and workload chain; an ambient AWS_PROFILE is refused rather than honored, so
// nobody's default profile is ever picked up silently). The region comes from --region, then AWS_REGION or
// AWS_DEFAULT_REGION, then the selected profile's region key in the AWS config files — never a silent default.
// The account is what STS proves the credentials belong to, and it is pinned for the rest of the command.

export interface AwsSelection {
  readonly region: string;
  readonly regionSource: "--region" | "environment" | "config file";
  readonly profile?: string;
}

function invalidRegion(value: string): never {
  throw awsFailure("EVE_LS_CONFIG_INVALID",
    `The AWS region "${value}" is not an AWS region name. Pass --region <region>, or set AWS_REGION.`);
}

// Pure part, tested without files: pick the region from the three sources in order.
export function resolveAwsRegionName(
  flagRegion: string | undefined,
  env: NodeJS.ProcessEnv,
  configFileRegion: string | undefined,
): { readonly region: string; readonly source: AwsSelection["regionSource"] } {
  const flag = flagRegion?.trim();
  if (flag !== undefined && flag !== "") {
    if (!LS_REGION_PATTERN.test(flag)) invalidRegion(flag);
    return { region: flag, source: "--region" };
  }
  const environment = env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim();
  if (environment !== undefined && environment !== "") {
    if (!LS_REGION_PATTERN.test(environment)) invalidRegion(environment);
    return { region: environment, source: "environment" };
  }
  if (configFileRegion !== undefined && configFileRegion.trim() !== "") {
    const region = configFileRegion.trim();
    if (!LS_REGION_PATTERN.test(region)) invalidRegion(region);
    return { region, source: "config file" };
  }
  throw awsFailure("EVE_AWS_REGION_MISSING",
    "No AWS region was selected.",
  );
}

export interface AwsResolveDeps {
  /** Reads the AWS config files for the region key; the default uses the SDK's own INI parsing. */
  readonly profileRegions?: (profile: string) => Promise<string | undefined>;
}

async function fileRegion(profile: string): Promise<string | undefined> {
  const profiles = await parseKnownFiles(profile === "default" ? {} : { profile }).catch(() => undefined);
  if (profiles === undefined) return undefined;
  const region = profiles[profile]?.region;
  return typeof region === "string" ? region : undefined;
}

export async function resolveAwsSelection(
  options: { readonly region?: string | undefined; readonly profile?: string | undefined },
  env: NodeJS.ProcessEnv,
  deps: AwsResolveDeps = {},
): Promise<AwsSelection> {
  if (options.profile !== undefined && !LS_PROFILE_PATTERN.test(options.profile)) {
    throw awsFailure("EVE_LS_CONFIG_INVALID", "The --profile option must be a nonempty AWS profile name.");
  }
  if (options.profile === undefined && (env.AWS_PROFILE || env.AWS_DEFAULT_PROFILE)) {
    throw awsFailure("EVE_LS_ACCESS_FAILED",
      "AWS_PROFILE is set in the environment, and Eden never selects a profile implicitly. Unset it, or pass the profile explicitly with --profile.");
  }
  const profile = options.profile ?? "default";
  const configFileRegion = await (deps.profileRegions ?? fileRegion)(profile);
  const { region, source } = resolveAwsRegionName(options.region, env, configFileRegion);
  const selection: AwsSelection = { region, regionSource: source };
  return options.profile === undefined ? selection : { ...selection, profile: options.profile };
}

export interface AwsResolvedConfig extends EveLightsailConfig {
  readonly regionSource: AwsSelection["regionSource"];
}

export interface AwsAccountDeps {
  /** The STS verification seam; the default builds the real credential chain and client. */
  readonly verify?: () => Promise<{ readonly account: string }>;
}

// Resolve the full pinned config: the selection, then the account STS proves. Two STS conversations per command
// in total (this one and the api's scope pin); both are reads.
export async function resolveAwsConfig(
  options: { readonly region?: string | undefined; readonly profile?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
  deps: AwsResolveDeps & AwsAccountDeps = {},
): Promise<AwsResolvedConfig> {
  const selection = await resolveAwsSelection(options, env, deps);
  let account: string;
  if (deps.verify !== undefined) {
    ({ account } = await deps.verify());
  } else {
    assertLightsailAmbientClean(selection.profile);
    const clientConfig = lightsailClientConfig(selection.region);
    const credentials = await loadLightsailCredentials(selection.profile, clientConfig);
    ({ account } = await verifyLightsailCaller(credentials, clientConfig));
  }
  if (!/^\d{12}$/u.test(account)) {
    throw awsFailure("EVE_LS_ACCESS_FAILED", "STS did not prove a 12-digit AWS account for the selected credentials.");
  }
  const validated = validateLightsailConfig({
    account, region: selection.region,
    ...(selection.profile === undefined ? {} : { profile: selection.profile }),
  });
  return { ...validated, regionSource: selection.regionSource };
}

// The remediation text for EVE_AWS_REGION_MISSING, kept in one place for the code table.
export const AWS_REGION_MISSING_REMEDIATION =
  "Pass --region <region>, set AWS_REGION, or set region in the AWS config file for the selected profile, then rerun the same command.";

export function awsResolutionFailure(error: unknown): never {
  if (error instanceof EveCliError) throw error;
  throw awsFailure("EVE_LS_ACCESS_FAILED", "The AWS selection could not be resolved.");
}

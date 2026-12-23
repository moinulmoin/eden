import { randomBytes, randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { refuseAwsCredentialsInProject } from "./eve-aws-config.js";
import { awsFailure } from "./eve-aws-contract.js";
import { resolveAwsConfig, type AwsResolveDeps, type AwsAccountDeps, type AwsResolvedConfig } from "./eve-aws-resolve.js";
import { check, safeText } from "./eve-checks.js";
import type { EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import {
  buildEveCandidate,
  checkEveCandidateInputs,
  checkEveWorldPairing,
  DEFAULT_EVE_HOST_REQUIREMENTS,
  DEFAULT_EVE_NODE_IMAGE,
  EveCompiledAgentError,
  readCompiledAgent,
  readInstalledManifest,
  runtimeConfigExclusion,
  untestedEveVersionWarning,
} from "./eve-candidate.js";
import { DOCKER_IMAGE_ID, selectDockerEngine } from "./eve-docker-engine.js";
import { EveDockerPostgresError, withEveDockerPostgresProbe } from "./eve-docker-postgres.js";
import {
  destroyLightsailServer,
  ensureLightsailServer,
  findLightsailServer,
  inspectLightsailServer,
  type EveLightsailDeps,
  type EveLightsailHandle,
} from "./eve-lightsail-lifecycle.js";
import { lightsailNames, LS_PRICE_TEXT, validateLightsailConfig } from "./eve-lightsail-contract.js";
import { createDockerEveProjectBuilder, revalidateEveProjectCandidateInputs, type EveCredentialCaptureFile } from "./eve-packaging.js";
import {
  EveRuntimeConfigError, prepareEveRuntimeInjection, readEveRuntimeConfig, type EveRuntimeConfig,
} from "./eve-runtime-config.js";
import { buildEveRuntimeImage, discardEveRuntimeImage, revalidateEveRuntimeCandidate } from "./eve-runtime-image.js";
import { runEveServerCommand } from "./eve-server-command.js";
import { EveCliError, type EveCliDiagnostic, type EveCliInvocation } from "./eve.js";

// The public --target aws: one Lightsail small server, wired through the Lightsail slice (create, firewall,
// credentials; eve-lightsail-*) and the server engine (images, containers, the update transaction, backup,
// restore; eve-server-*). This file owns what neither half has: argument-to-config resolution, the retired
// Fargate target's refusal, input validation, the local build, the DNS waiting state, the price printed before
// the first create, and the one result object per command. The order is fixed and deliberate: read local state
// and refuse legacy; check inputs and credentials; read what exists in AWS; build the image and check it
// locally; print the price; only then the first create. Nothing paid may exist before a good image does.

export interface EveAwsSmallInput {
  readonly invocation: EveCliInvocation;
  readonly cwd: string;
  readonly projectRoot: string;
  /** The invocation's environment came from an explicit --env, never the parser's preview default. */
  readonly explicitEnvironment?: boolean;
  /** The invocation's name was derived from the project, never typed by the user. */
  readonly derivedName?: boolean;
}

export interface EveAwsSmallDeps {
  readonly lightsail?: EveLightsailDeps;
  readonly resolve?: AwsResolveDeps & AwsAccountDeps;
  readonly resolveDns?: (hostname: string) => Promise<readonly string[]>;
  readonly runServer?: typeof runEveServerCommand;
  readonly env?: NodeJS.ProcessEnv;
}

export interface EveAwsSmallOutcome {
  readonly error: EveCliError | undefined;
  readonly resolved: { eveVersion?: string; world?: string };
}

const LEGACY_DOCS = "https://github.com/moinulmoin/eden/blob/v0.18.0/docs/aws.md";
const LEGACY_VERSION = "npx @moinulmoin/eden@0.18.0";

// A pasted command must work from any folder: every value the user gave is shell-quoted, and the project is
// absolute, resolved against the directory this command runs in.
function shq(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function projectPath(input: EveAwsSmallInput): string {
  return resolve(input.cwd, input.projectRoot);
}

interface AwsCommandOptions {
  readonly project: string;
  readonly environment: string;
  readonly name: string;
  readonly region: string;
  readonly profile: string | undefined;
}

// The one place every cleanup and resume command is built: project, environment, name, region and profile
// exactly as the user gave them, never a partial "same selectors" instruction.
function edenDestroyCommand(options: AwsCommandOptions): string {
  return `eden destroy --target aws --project ${shq(options.project)} --env ${shq(options.environment)} ` +
    `--name ${shq(options.name)} --region ${shq(options.region)}` +
    (options.profile === undefined ? "" : ` --profile ${shq(options.profile)}`) + " --delete-data";
}

function edenDeployResumeCommand(
  options: AwsCommandOptions & { readonly envFile: string | undefined; readonly domain: string | undefined },
): string {
  return `eden deploy --target aws --project ${shq(options.project)} --env ${shq(options.environment)} ` +
    `--name ${shq(options.name)} --region ${shq(options.region)}` +
    (options.profile === undefined ? "" : ` --profile ${shq(options.profile)}`) +
    (options.envFile === undefined ? "" : ` --env-file ${shq(options.envFile)}`) +
    (options.domain === undefined ? "" : ` --domain ${shq(options.domain)}`);
}

// The one function that says what may bill, per the ruling: exact names, exact destroy command. Every failure
// after a create and every "no record" answer uses it; the server's own slice uses its own copy for failures
// inside a create write, which never replaces the complete command here.
function billingEvidence(
  environment: string, name: string, region: string, profile: string | undefined, project: string,
): { readonly resources: string; readonly destroyCommand: string } {
  const names = lightsailNames({ environment, name });
  return {
    resources: `the server ${names.instance} (about $12/month) and the address ${names.staticIp}`,
    destroyCommand: edenDestroyCommand({ project, environment, name, region, profile }),
  };
}

function billingDiagnostic(evidence: { readonly resources: string; readonly destroyCommand: string }): EveCliDiagnostic {
  return {
    code: "AWS-BILLING", source: "aws",
    message: `${evidence.resources} may exist and keep billing. Remove them with: ${evidence.destroyCommand}`,
  };
}

// The retired Fargate target's refusal. The remediation carries a real 0.18.0 command template — the new CLI's
// arguments are not the old one's, so "the same arguments" never worked: old-style selectors, the original
// config file, and a link to the immutable 0.18.0 documentation with its SDK setup. Backup and restore have no
// 0.18.0 equivalent: they never existed there.
function legacyCommand(awsConfig: string, project: string, environment: string, name: string): string {
  return `${LEGACY_VERSION} destroy --target aws --aws-config ${shq(awsConfig)} --project ${shq(project)} ` +
    `--env ${shq(environment)} --name ${shq(name)}`;
}

// The retired Fargate target's refusal. The remediation carries a real 0.18.0 command — the new CLI's
// arguments are not the old one's, so "the same arguments" never worked. The command's selectors are certain
// and nothing else: the user's own explicit --env and --name together, or the one record whose name matches
// the explicit --name, or the single deployment the project holds. A derived name, the defaulted preview
// environment, or a guess across several records can point at the wrong deployment, and following the printed
// command in 0.18.0 destroys whatever it names — so then the records are listed and no command is printed at
// all. Either way the immutable 0.18.0 documentation carries the setup. Backup and restore have no 0.18.0
// equivalent: they never existed there.
function legacyFailure(evidence: string, options: {
  readonly project: string;
  readonly awsConfig?: string | undefined;
  readonly match?: { environment?: string | undefined; name?: string | undefined } | undefined;
  readonly records?: readonly { environment: string; name: string }[] | undefined;
}): EveCliError {
  const awsConfig = options.awsConfig ?? "<path-to-your-aws-config>";
  const records = options.records ?? [];
  const explicitName = typeof options.match?.name === "string" && options.match.name !== "" ? options.match.name : undefined;
  const explicitEnvironment = typeof options.match?.environment === "string" && options.match.environment !== ""
    ? options.match.environment : undefined;
  let command: string | undefined;
  if (explicitName !== undefined && explicitEnvironment !== undefined) {
    // The user's own selectors can never be the wrong deployment: the command names exactly what they asked
    // for, and a 0.18.0 run against a deployment that never existed removes nothing.
    command = legacyCommand(awsConfig, options.project, explicitEnvironment, explicitName);
  } else if (explicitName !== undefined) {
    // The name without its environment: certain only when exactly one record carries it.
    const matching = records.filter((record) => record.name === explicitName);
    if (matching.length === 1) {
      const only = matching[0] as { environment: string; name: string };
      command = legacyCommand(awsConfig, options.project, only.environment, only.name);
    }
  } else if (records.length === 1) {
    const only = records[0] as { environment: string; name: string };
    // One record is certain only when the user's typed environment does not contradict it: --env production
    // over a lone preview record would print a destroy command for a deployment the user did not mean.
    if (explicitEnvironment === undefined || explicitEnvironment === only.environment) {
      command = legacyCommand(awsConfig, options.project, only.environment, only.name);
    }
  }
  const listing = records.length === 0
    ? ""
    : ` The project holds ${records.length} retired ${records.length === 1 ? "deployment" : "deployments"}: ` +
      records.map((record) => `${record.environment}/${record.name}`).join(", ") + ".";
  const guidance = command === undefined
    ? "No retired deployment is picked out with certainty, so no destroy command is printed: destroying the wrong one is worse than no command." +
      ` Read the original --env and --name of the deployment${listing === "" ? "" : " from the list"} and the 0.18.0 setup at ${LEGACY_DOCS}, ` +
      `then run ${LEGACY_VERSION} destroy with those old-style selectors and your original config file.${listing}`
    : "Manage or destroy the retired deployment with the last version that supports it, for example " +
      `${command} (its own --project/--env/--name, not this command's). Its setup and config file are documented at ${LEGACY_DOCS}.${listing}`;
  return new EveCliError({
    code: "EVE_AWS_LEGACY_TARGET", source: "aws",
    message:
      `This version's AWS target is the small Lightsail server; ${evidence} belongs to the retired Fargate target. ` +
      "Nothing was built or created. Its resources may still be billing.",
    remediation:
      `${guidance} Backup and restore have no 0.18.0 equivalent: they never existed for the retired target.`,
    diagnostics: [{ code: "AWS-LEGACY", source: "aws", message: evidence }],
  });
}

// The retired layout keeps one directory per target under targets/, named <environment>-<name>; each one is
// a deployment the printed command could name. Directory names are the evidence — a corrupt record file
// never erases the deployment it stood for.
async function readLegacyFargateRecords(legacyRoot: string): Promise<{ environment: string; name: string }[]> {
  const records: { environment: string; name: string }[] = [];
  const targetEntries = await readdir(join(legacyRoot, "targets")).catch(() => [] as string[]);
  for (const entry of targetEntries) {
    const info = await lstat(join(legacyRoot, "targets", entry)).catch(() => undefined);
    if (info?.isDirectory() !== true) continue;
    const split = /^(preview|production)-(.+)$/u.exec(entry);
    if (split !== null && split[1] !== undefined && split[2] !== undefined) {
      records.push({ environment: split[1], name: split[2] });
    }
  }
  return records;
}

// The retired target's only local evidence is the providers/aws state tree. Anything there — a target record,
// a lock, a generation — means a Fargate deployment once existed in this project, and missing files never prove
// nothing is billing. The refusal fires before any build, any credential resolution and any AWS call. Only a
// confirmed-empty or confirmed-absent directory is not evidence: an unreadable one is, because absence cannot
// be proven.
async function assertNoLegacyFargate(
  input: EveAwsSmallInput,
  invocation: EveCliInvocation,
): Promise<void> {
  const legacyRoot = join(input.projectRoot, ".eden", "eve-deploy", "providers", "aws");
  const entries = await readdir(legacyRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw legacyFailure("the unreadable state at .eden/eve-deploy/providers/aws", { project: projectPath(input) });
  });
  if (entries === undefined) return;
  const records = await readLegacyFargateRecords(legacyRoot);
  // The match is the user's own selectors and nothing else: a derived name or the defaulted preview environment
  // must never print a command for a deployment the user did not name, because following it in 0.18.0 destroys
  // whatever it names.
  throw legacyFailure(
    `the state at .eden/eve-deploy/providers/aws (${entries.length} ${entries.length === 1 ? "entry" : "entries"})`,
    {
      project: projectPath(input),
      match: {
        environment: input.explicitEnvironment === true ? invocation.environment : undefined,
        name: input.derivedName === true ? undefined : invocation.name,
      },
      records,
    });
}

// --aws-config never reaches the parser: index.ts refuses it before anything else. This is the same refusal for
// a config path that arrived through a programmatic invocation, with the explicit selectors the command itself
// carried — a defaulted preview environment is not the user's selector, so it never narrows the match.
export async function legacyAwsConfigFailure(
  awsConfig: string | undefined, project: string,
  selectors: { environment?: string | undefined; name?: string | undefined } = {},
): Promise<EveCliError> {
  const records = await readLegacyFargateRecords(join(project, ".eden", "eve-deploy", "providers", "aws"));
  return legacyFailure("the --aws-config file", {
    project,
    ...(awsConfig === undefined ? {} : { awsConfig }),
    match: selectors,
    records,
  });
}

async function resolveConfig(
  invocation: EveCliInvocation, deps: EveAwsSmallDeps,
): Promise<AwsResolvedConfig> {
  const options: { region?: string; profile?: string } = {};
  if (invocation.region !== undefined) options.region = invocation.region;
  if (invocation.profile !== undefined) options.profile = invocation.profile;
  const resolved = await resolveAwsConfig(options, deps.env ?? process.env, deps.resolve ?? {});
  return { ...validateLightsailConfig(resolved), regionSource: resolved.regionSource };
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

// Resolve the one A-record question: does the domain point at the server, exactly? NXDOMAIN, a resolver error,
// another address, or extra addresses all mean waiting: the user gets the address and the one record to add.
async function dnsPointsAt(
  deps: EveAwsSmallDeps, domain: string, ip: string,
): Promise<boolean> {
  const resolveDns = deps.resolveDns ?? (async (hostname: string) => {
    const { resolve4 } = await import("node:dns/promises");
    return resolve4(hostname);
  });
  const addresses = await resolveDns(domain).catch(() => [] as const);
  return addresses.length === 1 && addresses[0] === ip;
}

interface AwsCommandResult {
  readonly command: `eden ${EveCliInvocation["command"]}`;
  readonly target: "aws";
  readonly environment: EveCliInvocation["environment"];
  readonly name: string;
  readonly region?: string;
  readonly checks: readonly EvePreflightCheck[];
  readonly warnings: readonly EvePreflightWarning[];
  readonly ok: boolean;
  readonly deployment?: {
    readonly status: "deployed" | "updated" | "waiting-dns";
    readonly origin?: string;
    readonly imageId?: string;
    readonly generationId?: string;
    readonly address?: string;
    readonly dnsRecord?: string;
    readonly destroyCommand?: string;
    readonly resumeCommand?: string;
  };
  readonly candidate?: unknown;
  readonly backup?: { readonly pair: string; readonly pairs: readonly string[] };
  readonly restore?: { readonly pair: string };
  readonly status?: "destroyed" | "absent";
  readonly retainedSnapshots?: readonly { readonly name: string; readonly sizeInGb: number }[];
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly remediation: string;
    readonly source: string;
    readonly diagnostics?: readonly { readonly code: string; readonly message: string; readonly source?: string }[];
  };
}

function failureOf(error: unknown): EveCliError {
  if (error instanceof EveCliError) return error;
  if (error instanceof EveRuntimeConfigError) {
    return new EveCliError({ code: error.code, message: error.message, remediation: error.remediation, source: error.source ?? "aws" });
  }
  return awsFailure("EVE_LS_ACCESS_FAILED",
    `The AWS command stopped without a verified outcome: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}.`);
}

// The local build both preflight and deploy share: input validation, the immutable candidate, the disposable
// boot proof, the exact runtime image. Preflight discards the image; deploy keeps it on the local engine and
// ships exactly those bytes. Any failed or blocked input check stops the command before the build starts.
interface AwsServerBuild {
  readonly generationId: string;
  readonly imageId: string | undefined;
  readonly runtimeConfig: EveRuntimeConfig;
  readonly generationRoot: string;
  readonly engine: {
    readonly socket: string;
    readonly assertPinned: () => Promise<void>;
  };
  readonly eveVersion?: string;
  readonly world?: string;
}

async function buildAwsServerCandidate(
  input: EveAwsSmallInput,
  checks: EvePreflightCheck[],
  warnings: EvePreflightWarning[],
  options: { readonly deploy: boolean; readonly credentialFiles: readonly EveCredentialCaptureFile[] },
): Promise<AwsServerBuild> {
  const request = {
    command: "deploy" as const,
    cwd: input.cwd,
    projectRoot: input.projectRoot,
    environment: input.invocation.environment,
    name: input.invocation.name ?? "preflight",
    ...(input.invocation.envFile === undefined ? {} : { envFile: input.invocation.envFile }),
  };
  const inputs = await checkEveCandidateInputs(request, {
    runtimeConfigLoader: (path: string, cwd: string) => readEveRuntimeConfig(path, { cwd }),
  });
  checks.push(...inputs.checks);
  warnings.push(...inputs.warnings);
  const runtimeConfig = inputs.runtimeConfig;
  const failedInput = inputs.checks.find((entry) => entry.status === "failed" || entry.status === "blocked");
  if (runtimeConfig === undefined || failedInput !== undefined) {
    throw new EveCliError({
      code: "EVE_PREFLIGHT_FAILED",
      message: failedInput === undefined
        ? "The runtime env file did not validate."
        : `The candidate inputs did not validate: ${failedInput.id}.`,
      remediation: "Fix each failed check using its remediation, then rerun the same command.",
    });
  }
  const hasOwnDatabase = runtimeConfig.withProtectedValues((values) => values.WORKFLOW_POSTGRES_URL !== undefined);
  if (hasOwnDatabase) {
    runtimeConfig.dispose();
    throw new EveCliError({
      code: "EVE_SERVER_EXTERNAL_DATABASE", source: "server",
      message: "The env file defines WORKFLOW_POSTGRES_URL; the AWS target owns its included Postgres.",
      remediation: "Remove WORKFLOW_POSTGRES_URL from the env file; the server target owns its included Postgres. External databases are not supported.",
    });
  }
  let disposed = false;
  const dispose = () => {
    if (!disposed) {
      disposed = true;
      runtimeConfig.dispose();
    }
  };
  let builtImage: { readonly imageId: string; readonly generationId: string; readonly generationRoot: string; readonly socket: string; readonly assertPinned: () => Promise<void> } | undefined;
  let buildDelivered = false;
  try {
    const engine = await selectDockerEngine(input.projectRoot).catch((error: unknown) => {
      throw new EveCliError({
        code: error instanceof EveCliError ? error.code : "EVE_DOCKER_DAEMON_UNAVAILABLE",
        message: error instanceof Error ? error.message : "The local Docker engine is unavailable.",
        remediation: error instanceof EveCliError ? error.remediation : "Start Docker, then rerun the same command.",
      });
    });
    checks.push(check("AWS-BUILD-ENGINE", "passed", "The pinned local Docker engine is available for the image build."));
    const generationId = options.deploy ? `server-${randomUUID().replaceAll("-", "")}` : `aws-preflight`;
    const writer = { writeEvidence: () => Promise.resolve(), promote: () => Promise.resolve("") };
    const generationsRoot = join(input.projectRoot, ".eden", "eve-deploy", "providers", "server", "targets",
      `${input.invocation.environment}-${input.invocation.name ?? "preflight"}`, "generations");
    const exclusion = {
      ...runtimeConfigExclusion(runtimeConfig),
      credentialFiles: options.credentialFiles,
    };
    const prepared = await buildEveCandidate(request, {
      generationId,
      credentialFiles: options.credentialFiles,
      builder: createDockerEveProjectBuilder({
        nodeImage: DEFAULT_EVE_NODE_IMAGE,
        scope: { socket: engine.socket, engineId: engine.id, assertPinned: engine.assertPinned, writer },
      }),
    }, generationsRoot, runtimeConfig as EveRuntimeConfig, checks);
    const built = prepared.packaging.candidate;
    await prepared.discardPackagingImage();
    if (built === null || !prepared.packaging.deployable) {
      throw new EveCliError({
        code: "EVE_BUILD_FAILED", message: "The immutable Eve candidate could not be built.", source: "aws",
        remediation: "Read the failed build check, resolve its cause, then retry the same command.",
      });
    }
    let compiled;
    try {
      compiled = await readCompiledAgent(built);
    } catch (error) {
      if (!(error instanceof EveCompiledAgentError)) throw error;
      throw new EveCliError({ code: error.code, message: error.message, remediation: error.remediation, source: "aws" });
    }
    const pairing = await checkEveWorldPairing(built, compiled.world);
    const worldVersion = (await readInstalledManifest(built.snapshotRoot, "@workflow/world-postgres"))?.version;
    if (compiled.world !== "@workflow/world-postgres" || pairing?.status !== "passed" || typeof worldVersion !== "string") {
      throw new EveCliError({
        code: "EVE_SERVER_PROBE_FAILED", source: "server",
        message: "The compiled project does not prove an Eve-compatible Postgres World; the AWS target requires @workflow/world-postgres.",
        remediation: "Configure @workflow/world-postgres paired with Eve, then rerun the same command.",
      });
    }
    checks.push(check("AWS-WORLD", "passed", "The compiled Postgres World pairs with the installed Eve build."));
    const untested = untestedEveVersionWarning(built.eveVersion);
    if (untested !== undefined) warnings.push(untested);

    const injection = await prepareEveRuntimeInjection(runtimeConfig, { mode: "preflight" });
    let imageId: string | undefined;
    let retained = false;
    // The probe evidence is validated as 32 hex characters, which no
    // generation id shape can guarantee — "aws-preflight" is eight letters.
    // It is its own random nonce, never derived from the generation.
    const probeEvidence = { engineId: engine.id, nonce: randomBytes(16).toString("hex"), writer };
    try {
      await withEveDockerPostgresProbe(engine.socket, input.projectRoot, probeEvidence, async (probeEnv) => {
        await engine.assertPinned();
        const tested = await buildEveRuntimeImage({
          candidate: built,
          nodeImage: prepared.nodeImage,
          hostRequirements: DEFAULT_EVE_HOST_REQUIREMENTS,
          target: "docker",
          dockerHost: engine.socket,
          assertPinned: engine.assertPinned,
          bootNetwork: probeEnv.network,
          bootPostgresUrl: probeEnv.postgresUrl,
          bootProbeEvidence: probeEvidence,
          runtimeInjection: injection,
          workflowWorld: "@workflow/world-postgres",
          publicOrigin: "http://127.0.0.1:8080",
          retainImage: true,
        });
        checks.push(...tested.checks.map((item) => check(
          item.id, item.status === "pass" ? "passed" : "failed", item.reason, item.remediation ?? undefined,
        )));
        const testedId = tested.image?.imageId;
        if (testedId !== undefined && DOCKER_IMAGE_ID.test(testedId) && tested.cleanup.imageRetained) {
          imageId = testedId;
          retained = true;
        }
        if (!tested.deployable || !tested.cleanup.verified || tested.cleanup.imageIdentity !== "exact" ||
          !tested.cleanup.bootContainerRemoved || imageId === undefined) {
          throw new EveCliError({
            code: "EVE_BUILD_FAILED", source: "aws",
            message: "The disposable runtime boot did not prove boot, exact image identity, health and cleanup.",
            remediation: "Read the failed build check, resolve its cause, then retry the same command.",
          });
        }
      });
    } catch (error: unknown) {
      if (error instanceof EveDockerPostgresError) {
        throw new EveCliError({ code: error.code, message: error.message, remediation: error.remediation, source: "aws" });
      }
      throw error;
    } finally {
      // Preflight proves and discards; deploy keeps exactly this image on the local engine for the transfer.
      if (retained && imageId !== undefined && !options.deploy) {
        await discardEveRuntimeImage({
          imageId, generationId, generationRoot: built.generationRoot,
          dockerHost: engine.socket, assertPinned: engine.assertPinned,
        }).catch(() => false);
        retained = false;
      }
    }
    if (options.deploy && imageId !== undefined) {
      builtImage = { imageId, generationId, generationRoot: built.generationRoot, socket: engine.socket, assertPinned: engine.assertPinned };
    }
    await revalidateEveRuntimeCandidate(built);
    await revalidateEveProjectCandidateInputs(built, exclusion);
    await runtimeConfig.revalidate();
    checks.push(check("AWS-BUILD", "passed",
      options.deploy
        ? "The immutable candidate built and its disposable boot proof passed; deploy ships exactly this image."
        : "The immutable candidate built and its disposable boot proof passed; deploy ships an image of the same build process."));
    const failedBuild = checks.find((entry) => entry.status === "failed" || entry.status === "blocked");
    if (failedBuild !== undefined) {
      throw new EveCliError({
        code: "EVE_BUILD_FAILED", source: "aws",
        message: `The build did not pass: ${failedBuild.id}.`,
        remediation: "Read the failed build check, resolve its cause, then retry the same command.",
      });
    }
    disposed = true; // the caller owns the config from a successful build on
    buildDelivered = true;
    return {
      generationId,
      imageId: options.deploy ? imageId : undefined,
      runtimeConfig,
      generationRoot: built.generationRoot,
      engine: { socket: engine.socket, assertPinned: engine.assertPinned },
      eveVersion: built.eveVersion,
      world: compiled.world,
    };
  } finally {
    if (!disposed) dispose();
    if (!buildDelivered && builtImage !== undefined) {
      // A deploy-mode build that fails after retaining its image must not leave it on the local engine.
      await discardEveRuntimeImage({
        imageId: builtImage.imageId, generationId: builtImage.generationId, generationRoot: builtImage.generationRoot,
        dockerHost: builtImage.socket, assertPinned: builtImage.assertPinned,
      }).catch(() => false);
    }
  }
}

export async function runEveAwsSmallCommand(
  input: EveAwsSmallInput,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  deps: EveAwsSmallDeps = {},
): Promise<EveAwsSmallOutcome> {
  const { invocation } = input;
  const json = invocation.json === true;
  const checks: EvePreflightCheck[] = [];
  const warnings: EvePreflightWarning[] = [];
  let error: EveCliError | undefined;
  let resolved: { eveVersion?: string; world?: string } = {};
  let result: Partial<AwsCommandResult> = {};
  const command = `eden ${invocation.command}` as const;
  try {
    // 1. Local state first: the retired target's refusal fires before anything is built or created.
    await assertNoLegacyFargate(input, invocation);

    // 2. Input validation, before credentials, builds or AWS reads.
    if ((invocation.command === "preflight" || invocation.command === "deploy") && invocation.envFile === undefined) {
      throw awsFailure("EVE_LS_CONFIG_INVALID", `eden ${invocation.command} --target aws requires --env-file with the runtime environment.`);
    }
    if (invocation.command === "deploy" && invocation.domain !== undefined && !HOSTNAME.test(invocation.domain)) {
      throw awsFailure("EVE_LS_CONFIG_INVALID",
        `The --domain value "${invocation.domain.slice(0, 80)}" is not a DNS hostname. Nothing was created.`);
    }
    if (invocation.command === "destroy" && invocation.deleteData !== true) {
      throw awsFailure("EVE_LS_DELETE_DATA_REQUIRED",
        "Destroy removes the server and everything on it permanently. Nothing was read or written.");
    }
    if ((invocation.command === "backup" || invocation.command === "restore" || invocation.command === "destroy") &&
        (invocation.name === undefined || invocation.name === "")) {
      throw awsFailure("EVE_LS_CONFIG_INVALID",
        `eden ${invocation.command} --target aws requires --name: the data commands never derive a target name, because a wrong one touches the wrong server's data.`);
    }

    // 3. Credentials, account and region. The project is copied into the image: every file the SDK can read
    // for credentials must live outside it, and their identities guard both builds below.
    const config = await resolveConfig(invocation, deps);
    let credentialFiles: readonly EveCredentialCaptureFile[] = [];
    if (invocation.command === "preflight" || invocation.command === "deploy") {
      credentialFiles = await refuseAwsCredentialsInProject(input.projectRoot, config.profile);
    }
    checks.push(check("AWS-ACCESS", "passed",
      `The AWS credentials are verified in the selected account and region ${config.region}${config.profile === undefined ? "" : ` (profile ${config.profile})`}.`));
    const selector = { projectRoot: input.projectRoot, environment: invocation.environment, name: invocation.name ?? "" };
    const lsInput: { selector: typeof selector; config: typeof config; domain?: string } = { selector, config };
    const names = lightsailNames({ environment: invocation.environment, name: invocation.name ?? "" });
    const evidence = billingEvidence(invocation.environment, invocation.name ?? "", config.region, config.profile, projectPath(input));
    const runServer = deps.runServer ?? runEveServerCommand;

    // 4. Read what exists in AWS, read-only: the local record as-is (state errors propagate) and the fixed
    // names in the account. No writes of any kind happen before the image is built.
    const inspection = await inspectLightsailServer(lsInput, deps.lightsail ?? {});
    if (inspection.state === undefined && (inspection.instancePresent || inspection.staticIpPresent) &&
        invocation.command !== "destroy") {
      const what = [
        inspection.instancePresent ? `the server ${names.instance} (about $12/month plus snapshots)` : undefined,
        inspection.staticIpPresent ? `the static IP ${names.staticIp}` : undefined,
      ].filter((part) => part !== undefined).join(" and ");
      throw awsFailure("EVE_LS_CANDIDATE_UNRESOLVED",
        `The local record is gone but ${what} exists under this target's fixed name and may be billing. Nothing was changed. ` +
        "Use the folder that holds this target's .eden/ directory, choose another --name, or remove the resources in the Lightsail console.",
        [{ code: "AWS-CANDIDATES", source: "aws", message: what }]);
    }

    // The price stands whenever the next step can create a server: no instance on the fixed name and nothing
    // pinned blocking a create. A first deploy, a retry after a create that never landed and a fresh start on
    // a tombstone all qualify — a steady update of a proven server never prints it again.
    const deployState = inspection.state;
    const deployPinnedGone = !inspection.instancePresent && deployState !== undefined &&
      deployState.destroyed !== true && deployState.instanceArn !== null;
    const creationPossible = !inspection.instancePresent && !deployPinnedGone;

    // The address the target serves: an explicit --domain wins and replaces what the record remembers; without
    // one, the remembered domain keeps the public URL stable across updates — never a silent move to sslip.io.
    const rememberedDomain = deployState === undefined || deployState.destroyed === true ? undefined : deployState.domain;
    const effectiveDomain = invocation.domain ?? rememberedDomain;

    if (invocation.command === "preflight") {
      // Preflight is read-only toward AWS: build proof, credential verification, the target-state read just
      // done, and the price of what a first deploy would create. Nothing is ever written.
      const state = inspection.state;
      const tombstone = state?.destroyed === true;
      if (tombstone && (inspection.instancePresent || inspection.staticIpPresent)) {
        throw awsFailure("EVE_LS_CANDIDATE_UNRESOLVED",
          `The record says this target was destroyed, but ${evidence.resources} still hold the fixed names in the account and may be billing. Nothing was changed. ` +
          "Remove them in the Lightsail console when they are not needed, then run the same command again for a fresh server.");
      }
      if (creationPossible) checks.push(priceCheck());
      if (tombstone) {
        checks.push(check("AWS-TARGET-STATE", "passed",
          "The destroyed record is a tombstone of a proven-gone server; deploy starts fresh under this name."));
      } else if (state !== undefined) {
        // Only what was actually read back and verified is claimed: the server and the address each on their own.
        checks.push(check("AWS-TARGET-STATE", "passed",
          inspection.instancePresent && inspection.staticIpPresent
            ? "The recorded server and address exist in the account and verify against the target record."
            : inspection.instancePresent
              ? "The recorded server exists in the account and verifies against the target record; no address exists under the fixed name."
              : inspection.staticIpPresent
                ? "The recorded address exists in the account and verifies against the target record; no server exists under the fixed name."
                : "The target record exists; deploy will reconcile what it pins against the account."));
      } else {
        checks.push(check("AWS-TARGET-STATE", "passed", "No server exists for this target yet; nothing is billing for it."));
      }
      checks.push(check("AWS-ADDRESS", "passed", effectiveDomain === undefined
        ? "Deploy will serve the agent at the server's own <ip>.sslip.io address."
        : `Deploy will serve the agent at https://${effectiveDomain}.`));
      const built = await buildAwsServerCandidate(input, checks, warnings, { deploy: false, credentialFiles });
      built.runtimeConfig.dispose();
      resolved = {
        ...(built.eveVersion === undefined ? {} : { eveVersion: built.eveVersion }),
        ...(built.world === undefined ? {} : { world: built.world }),
      };
      result = { region: config.region };
    } else if (invocation.command === "deploy") {
      // 5. Build the image and check it locally. Nothing paid exists yet.
      const built = await buildAwsServerCandidate(input, checks, warnings, { deploy: true, credentialFiles });
      resolved = {
        ...(built.eveVersion === undefined ? {} : { eveVersion: built.eveVersion }),
        ...(built.world === undefined ? {} : { world: built.world }),
      };
      let handoff = false;
      try {
        // 6. Print the price before anything can be created: to stderr at once, for --json too, and into the
        // final object as the AWS-PRICE check row. A retry after a create that never landed prints it again.
        if (creationPossible) {
          stderr(LS_PRICE_TEXT);
          checks.push(priceCheck());
        }
        // 7. Only now may anything be created. The domain joins the record with the server, so every later
        // deploy without --domain keeps serving the same public address.
        let createRisk = creationPossible;
        const ensured = await ensureLightsailServer(
          effectiveDomain === undefined ? lsInput : { ...lsInput, domain: effectiveDomain },
          deps.lightsail ?? {}).catch((failure: unknown) => {
          // A create write may have landed even when its reply never came back.
          throwWithBilling(failure, evidence, createRisk);
        });
        createRisk = createRisk || ensured.created;
        checks.push(check("AWS-SERVER", "passed",
          ensured.created
            ? "The Lightsail server, its static IP and its firewall are created and verified; ssh is open only to Lightsail itself, never to any address."
            : "The Lightsail server, its static IP and its firewall are verified; ssh is open only to Lightsail itself, never to any address."));
        const handle: EveLightsailHandle = ensured.handle;

        // DNS waiting is not a failure: the server exists either way, and the same command resumes. Nothing is
        // installed while the name does not point at the server, because the certificate cannot issue before then.
        if (effectiveDomain !== undefined && !(await dnsPointsAt(deps, effectiveDomain, handle.publicIp))) {
          const dnsRecord = `${effectiveDomain} A ${handle.publicIp}`;
          result = {
            region: config.region,
            deployment: {
              status: "waiting-dns",
              address: handle.publicIp,
              dnsRecord,
              destroyCommand: evidence.destroyCommand,
              resumeCommand: edenDeployResumeCommand({
                project: projectPath(input),
                environment: invocation.environment,
                name: invocation.name ?? "",
                region: config.region,
                profile: config.profile,
                // The env file resolves against this command's working directory, like the run itself reads it.
                envFile: invocation.envFile === undefined ? undefined : resolve(input.cwd, invocation.envFile),
                domain: effectiveDomain,
              }),
            },
          };
        } else {
          checks.push(check("AWS-ADDRESS", "passed", effectiveDomain === undefined
            ? `The agent will serve at the server's own ${handle.publicIp}.sslip.io address.`
            : `The agent will serve at https://${effectiveDomain}.`));
          const outcome = await runServer({
            command: "deploy",
            connect: () => handle.connect(),
            cwd: input.cwd,
            projectRoot: input.projectRoot,
            name: selector.name,
            environment: invocation.environment,
            prebuilt: {
              generationId: built.generationId,
              imageId: built.imageId as string,
              runtimeConfig: built.runtimeConfig,
              generationRoot: built.generationRoot,
            },
            ...(effectiveDomain === undefined ? {} : { domain: effectiveDomain }),
          });
          handoff = true; // the engine owns the config and the image from here, discard or not
          checks.push(...outcome.checks);
          warnings.push(...outcome.warnings);
          if (!outcome.ok || outcome.deployment === undefined) {
            const failure = outcome.error;
            throwWithBilling(new EveCliError({
              code: failure?.code ?? "EVE_SERVER_UPDATE_FAILED",
              message: failure?.message ?? "The server deploy did not complete.",
              remediation: failure?.remediation ?? "Rerun the same command; the server finishes any interrupted update from its own record.",
              source: failure?.source ?? "server",
            }), evidence, createRisk);
          }
          result = {
            region: config.region,
            deployment: {
              status: outcome.deployment.status,
              origin: outcome.deployment.origin,
              imageId: outcome.deployment.imageId,
              generationId: outcome.deployment.generationId,
            },
          };
        }
      } finally {
        // The runtime config belongs to the engine once it starts; before that it is this layer's. The local
        // image copy is useless after the command either way: the engine discards its own when it runs, and a
        // second discard is a safe no-op — so the copy always leaves with the command.
        if (!handoff) built.runtimeConfig.dispose();
        if (built.imageId !== undefined) {
          await discardEveRuntimeImage({
            imageId: built.imageId, generationId: built.generationId, generationRoot: built.generationRoot,
            dockerHost: built.engine.socket, assertPinned: built.engine.assertPinned,
          }).catch(() => false);
        }
      }
    } else if (invocation.command === "backup" || invocation.command === "restore") {
      const found = await findLightsailServer(lsInput, deps.lightsail ?? {});
      if (found.kind !== "found") {
        throw new EveCliError({
          code: "EVE_SERVER_NOT_DEPLOYED", source: "server",
          message:
            `This project has no AWS server record for ${invocation.environment}-${invocation.name ?? ""}. ` +
            `Without the record nothing can be proven ours: ${evidence.resources} may exist under the fixed names and keep billing, ` +
            "and Eden never adopts or removes what it cannot prove it created.",
          remediation:
            "Use the project folder that holds this target's .eden/ directory — the record is the ownership proof — " +
            "or inspect the exact names in the Lightsail console. When nothing should exist, remove what you can prove " +
            `yours by hand there. When the record exists here, retry the same ${invocation.command}; ` +
            `with the record recovered and the resources proven yours, remove everything with: ${evidence.destroyCommand}.`,
          diagnostics: [billingDiagnostic(evidence)],
        });
      }
      const outcome = await runServer({
        command: invocation.command,
        connect: () => found.handle.connect(),
        cwd: input.cwd,
        projectRoot: input.projectRoot,
        name: selector.name,
        environment: invocation.environment,
        ...(invocation.pair === undefined ? {} : { pair: invocation.pair }),
        ...(invocation.again === true ? { again: true } : {}),
      });
      warnings.push(...outcome.warnings);
      if (!outcome.ok) {
        const failure = outcome.error;
        throw new EveCliError({
          code: failure?.code ?? "EVE_SERVER_UPDATE_FAILED",
          message: failure?.message ?? `The ${invocation.command} did not complete.`,
          remediation: failure?.remediation ?? `Retry the same ${invocation.command} command.`,
          source: failure?.source ?? "server",
        });
      }
      result = { region: config.region };
      if (outcome.backup !== undefined) result = { ...result, backup: outcome.backup };
      if (outcome.restore !== undefined) result = { ...result, restore: outcome.restore };
    } else {
      // destroy: the engine's server-side cleanup is unnecessary — deleting the instance deletes its disk,
      // which is the superset of everything remove would delete. --delete-data is enforced by the slice.
      const destroyed = await destroyLightsailServer({
        ...lsInput, deleteData: invocation.deleteData === true,
      }, deps.lightsail ?? {});
      result = {
        region: config.region,
        status: destroyed.status,
        ...(destroyed.retainedSnapshots.length === 0 ? {} : { retainedSnapshots: destroyed.retainedSnapshots }),
      };
      if (destroyed.retainedSnapshots.length > 0) {
        warnings.push({
          id: "EVE_LS_SNAPSHOTS_RETAINED",
          message: `${destroyed.retainedSnapshots.length} manual ${destroyed.retainedSnapshots.length === 1 ? "snapshot" : "snapshots"} ` +
            "survive the server and keep billing at $0.05 per GB-month; they are never deleted.",
          remediation: "Delete them in the Lightsail console when they are no longer needed.",
        });
      }
    }
  } catch (failure: unknown) {
    error = failureOf(failure);
  }
  if (error === undefined && result.region === undefined) {
    error = awsFailure("EVE_LS_ACCESS_FAILED", "The AWS command ended without a verified outcome.");
  }
  const output: AwsCommandResult = {
    command,
    target: "aws",
    environment: invocation.environment,
    name: invocation.name ?? "",
    checks: checks.map(({ message, remediation, ...value }) =>
      ({ ...value, message: safeText(message), ...(remediation === undefined ? {} : { remediation: safeText(remediation) }) })),
    warnings: warnings.map(({ message, remediation, ...value }) =>
      ({ ...value, message: safeText(message), ...(remediation === undefined ? {} : { remediation: safeText(remediation) }) })),
    ok: error === undefined,
    ...result,
    ...(error === undefined ? {} : {
      error: {
        code: error.code, message: safeText(error.message), remediation: safeText(error.remediation),
        source: safeText(error.source ?? "aws"),
        ...(error.diagnostics.length === 0 ? {} : {
          diagnostics: error.diagnostics.map(({ code, message, source }) => ({
            code, message: safeText(message), ...(source === undefined ? {} : { source: safeText(source) }),
          })),
        }),
      },
    }),
  };
  if (json) {
    stdout(JSON.stringify(output));
  } else {
    writeAwsHuman(output, stdout, stderr);
  }
  return { error, resolved };
}

// A failure after a create carries what may bill and the exact destroy command, attached as diagnostics when a
// paid resource may exist in doubt — never silently. Updates of a proven server are the user's own deployment:
// they carry no orphan billing, so createRisk limits the notice to a first create, attempted or certain.
function throwWithBilling(
  failure: unknown,
  evidence: { readonly resources: string; readonly destroyCommand: string },
  createRisk: boolean,
): never {
  const error = failureOf(failure);
  // The complete command is never suppressed: a partial "same selectors" notice from inside the create write
  // does not satisfy it. Only an identical command already present does.
  if (!createRisk || error.diagnostics.some((diagnostic) => diagnostic.message.includes(evidence.destroyCommand))) throw error;
  throw new EveCliError({
    code: error.code, message: error.message, remediation: error.remediation, source: error.source ?? "aws",
    diagnostics: [...error.diagnostics, billingDiagnostic(evidence)],
  });
}

// The price stands before the first create: whenever this project has no server record yet, a deploy is about
// to write the most expensive resource it will ever write, so the user reads the cost first. It is a line of
// stderr output the moment the build passes and a check row in the result object — never a silent footnote
// after the fact.
function priceCheck(): EvePreflightCheck {
  return check("AWS-PRICE", "passed", LS_PRICE_TEXT);
}

function writeAwsHuman(
  output: AwsCommandResult,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): void {
  const price = output.checks.find((entry) => entry.id === "AWS-PRICE");
  const warningLines = output.warnings.flatMap(({ id, message, remediation }) => [
    `! ${id} — ${message}`,
    ...(remediation === undefined ? [] : [`  → ${remediation}`]),
  ]);
  if (output.error !== undefined) {
    for (const { id, status, message, remediation } of output.checks) {
      if (status !== "failed" && status !== "blocked") continue;
      stderr(`✗ ${id} — ${message}`);
      if (remediation !== undefined) stderr(`  → ${remediation}`);
    }
    for (const line of warningLines) stderr(line);
    stderr(`${output.error.code}: ${output.error.message}\n  → ${output.error.remediation}`);
    for (const diagnostic of output.error.diagnostics ?? []) {
      stderr(`${diagnostic.code}: ${diagnostic.message}`);
    }
    return;
  }
  if (output.deployment?.status === "waiting-dns") {
    stdout(`eden deploy: the server for target ${output.name} is ready at ${output.deployment.address ?? ""}.`);
    stdout(`While you wait, ssh is open only to Lightsail itself — never to any address — so it can witness the host keys the resumed command pins.`);
    stdout(`Add one DNS record, then resume with one command: ${output.deployment.dnsRecord ?? ""}`);
    if (output.deployment.resumeCommand !== undefined) stdout(output.deployment.resumeCommand);
    stdout(`The server bills about $12/month from now. Remove everything with: ${output.deployment.destroyCommand ?? ""}`);
    return;
  }
  if (output.deployment !== undefined) {
    stdout(`eden deploy: AWS target ${output.name} ${output.deployment.status} — ${output.deployment.origin ?? ""}`);
  } else if (output.command === "eden preflight") {
    // Preflight never creates anything: its service is the proof and the answer. The address row is part of
    // that answer for humans as it is in the JSON object.
    const address = output.checks.find((entry) => entry.id === "AWS-ADDRESS");
    if (address !== undefined) stdout(address.message);
    if (price !== undefined) stdout(price.message);
    stdout(`${output.command}: AWS target ${output.name} passed.`);
  } else if (output.backup !== undefined) {
    stdout(`eden backup: AWS target ${output.name} — pair ${output.backup.pair} verified on the server (${output.backup.pairs.length} retained).`);
  } else if (output.restore !== undefined) {
    stdout(`eden restore: AWS target ${output.name} — pair ${output.restore.pair} restored and healthy.`);
  } else if (output.status !== undefined) {
    stdout(`eden destroy: AWS target ${output.name} ${output.status}.`);
    for (const snapshot of output.retainedSnapshots ?? []) {
      stdout(`  manual snapshot kept: ${snapshot.name} (${snapshot.sizeInGb} GB, bills $0.05/GB-month)`);
    }
  } else {
    stdout(`${output.command}: AWS target ${output.name} passed.`);
  }
  for (const line of warningLines) stdout(line);
}

export type { AwsCommandResult };

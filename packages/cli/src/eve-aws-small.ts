import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { refuseAwsCredentialsInProject } from "./eve-aws-config.js";
import { awsFailure } from "./eve-aws-contract.js";
import { resolveAwsConfig, type AwsResolveDeps, type AwsAccountDeps } from "./eve-aws-resolve.js";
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
  type EveLightsailDeps,
  type EveLightsailHandle,
} from "./eve-lightsail-lifecycle.js";
import { lightsailLayout, readLightsailTargetState } from "./eve-lightsail-state.js";
import { LS_PRICE_TEXT, validateLightsailConfig } from "./eve-lightsail-contract.js";
import { createDockerEveProjectBuilder, revalidateEveProjectCandidateInputs } from "./eve-packaging.js";
import {
  EveRuntimeConfigError, prepareEveRuntimeInjection, readEveRuntimeConfig, type EveRuntimeConfig,
} from "./eve-runtime-config.js";
import { buildEveRuntimeImage, discardEveRuntimeImage, revalidateEveRuntimeCandidate } from "./eve-runtime-image.js";
import { runEveServerCommand } from "./eve-server-command.js";
import { EveCliError, type EveCliInvocation } from "./eve.js";

// The public --target aws: one Lightsail small server, wired through the Lightsail slice (create, firewall,
// credentials; eve-lightsail-*) and the server engine (images, containers, the update transaction, backup,
// restore; eve-server-*). This file owns only what neither half has: argument-to-config resolution, the retired
// Fargate target's refusal, the DNS waiting state, the price printed before the first create, and the one result
// object per command. It never touches the server itself; every mutation crosses one of the two halves.

export interface EveAwsSmallInput {
  readonly invocation: EveCliInvocation;
  readonly cwd: string;
  readonly projectRoot: string;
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

function legacyFailure(what: string): EveCliError {
  return awsFailure("EVE_AWS_LEGACY_TARGET",
    `This version's AWS target is the small Lightsail server; ${what} belongs to the retired Fargate target. ` +
    "Nothing was built or created. Its resources may still be billing.");
}

// The retired target's only local evidence is the providers/aws state tree. Anything there — a target record,
// a lock, a generation — means a Fargate deployment once existed in this project, and missing files never prove
// nothing is billing. Even a destroyed record can carry retained EFS and log groups. The refusal fires before
// any build, any credential resolution and any AWS call.
async function assertNoLegacyFargate(projectRoot: string): Promise<void> {
  const legacyRoot = join(projectRoot, ".eden", "eve-deploy", "providers", "aws");
  const entries = await readdir(legacyRoot).catch(() => undefined);
  if (entries === undefined) return;
  throw legacyFailure(`the state at .eden/eve-deploy/providers/aws (${entries.length} ${entries.length === 1 ? "entry" : "entries"})`);
}

// --aws-config never reaches the parser: index.ts refuses it before anything else. This is the same refusal for
// a config path that arrived through a programmatic invocation.
export function legacyAwsConfigFailure(): EveCliError {
  return legacyFailure("the --aws-config file");
}

async function resolveConfig(
  invocation: EveCliInvocation, deps: EveAwsSmallDeps,
): Promise<{ account: string; region: string; profile?: string }> {
  const options: { region?: string; profile?: string } = {};
  if (invocation.region !== undefined) options.region = invocation.region;
  if (invocation.profile !== undefined) options.profile = invocation.profile;
  const resolved = await resolveAwsConfig(options, deps.env ?? process.env, deps.resolve ?? {});
  return validateLightsailConfig(resolved);
}

// The price stands before the first create: whenever this project has no server record yet, a deploy is about
// to write the most expensive resource it will ever write, so the user reads the cost first. It is a line of
// human output and a check row in the result object — never a silent footnote after the fact.
function priceCheck(): EvePreflightCheck {
  return check("AWS-PRICE", "passed", LS_PRICE_TEXT);
}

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

// The server engine's build phase, duplicated here for preflight: candidate, pairing, disposable boot proof.
// The duplication is deliberate for this slice (the engine's copy is inside its deploy flow); when the engine
// exports its build this collapses into one call.
async function buildAwsServerCandidate(
  input: EveAwsSmallInput, checks: EvePreflightCheck[], warnings: EvePreflightWarning[],
): Promise<{ eveVersion?: string; world?: string }> {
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
  if (runtimeConfig === undefined) {
    throw new EveCliError({
      code: "EVE_PREFLIGHT_FAILED",
      message: "The runtime env file did not validate.",
      remediation: "Fix each failed check using its remediation, then rerun eden preflight.",
    });
  }
  const hasOwnDatabase = runtimeConfig.withProtectedValues((values) => values.WORKFLOW_POSTGRES_URL !== undefined);
  if (hasOwnDatabase) {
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
  try {
    const engine = await selectDockerEngine(input.projectRoot).catch((error: unknown) => {
      throw new EveCliError({
        code: error instanceof EveCliError ? error.code : "EVE_DOCKER_DAEMON_UNAVAILABLE",
        message: error instanceof Error ? error.message : "The local Docker engine is unavailable.",
        remediation: error instanceof EveCliError ? error.remediation : "Start Docker, then rerun the same command.",
      });
    });
    checks.push(check("AWS-BUILD-ENGINE", "passed", "The pinned local Docker engine is available for the image build."));
    const generationId = `aws-preflight`;
    const writer = { writeEvidence: () => Promise.resolve(), promote: () => Promise.resolve("") };
    const generationsRoot = join(input.projectRoot, ".eden", "eve-deploy", "providers", "server", "targets",
      `${input.invocation.environment}-${input.invocation.name ?? "preflight"}`, "generations");
    const prepared = await buildEveCandidate(request, {
      generationId,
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
    const probeEvidence = { engineId: engine.id, nonce: generationId, writer };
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
      if (retained && imageId !== undefined) {
        await discardEveRuntimeImage({
          imageId, generationId, generationRoot: built.generationRoot,
          dockerHost: engine.socket, assertPinned: engine.assertPinned,
        }).catch(() => false);
      }
    }
    await revalidateEveRuntimeCandidate(built);
    await revalidateEveProjectCandidateInputs(built, runtimeConfigExclusion(runtimeConfig));
    await runtimeConfig.revalidate();
    checks.push(check("AWS-BUILD", "passed", "The immutable candidate built and its disposable boot proof passed; every deploy ships this exact image."));
    return { eveVersion: built.eveVersion, world: compiled.world };
  } finally {
    dispose();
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
    await assertNoLegacyFargate(input.projectRoot);
    const config = await resolveConfig(invocation, deps);
    // The project is copied into the image: every file the SDK can read for credentials must live outside it.
    if (invocation.command === "preflight" || invocation.command === "deploy") {
      await refuseAwsCredentialsInProject(input.projectRoot, config.profile);
    }
    checks.push(check("AWS-ACCESS", "passed",
      `The AWS credentials are verified in the selected account and region ${config.region}${config.profile === undefined ? "" : ` (profile ${config.profile})`}.`));
    const selector = { projectRoot: input.projectRoot, environment: invocation.environment, name: invocation.name ?? "" };
    const lsInput = { selector, config };
    const runServer = deps.runServer ?? runEveServerCommand;

    if (invocation.command === "preflight") {
      // No AWS writes of any kind: build proof, credential verification and the price of what a first deploy creates.
      const state = await readLightsailTargetState(lightsailLayout(selector), config).catch(() => undefined);
      if (state === undefined) checks.push(priceCheck());
      resolved = await buildAwsServerCandidate(input, checks, warnings);
      result = { region: config.region };
    } else if (invocation.command === "deploy") {
      if (invocation.envFile === undefined) {
        throw awsFailure("EVE_LS_CONFIG_INVALID", "Deploy requires --env-file with the runtime environment.");
      }
      const state = await readLightsailTargetState(lightsailLayout(selector), config).catch(() => undefined);
      if (state === undefined) checks.push(priceCheck());
      const ensured = await ensureLightsailServer(lsInput, deps.lightsail ?? {});
      checks.push(check("AWS-SERVER", "passed",
        ensured.created
          ? "The Lightsail server, its static IP and its firewall are created and verified; port 22 is closed."
          : "The Lightsail server, its static IP and its firewall are verified; port 22 is closed."));
      const handle: EveLightsailHandle = ensured.handle;

      // DNS waiting is not a failure: the server exists either way, and the same command resumes. Nothing is
      // installed while the name does not point at the server, because the certificate cannot issue before then.
      if (invocation.domain !== undefined && !(await dnsPointsAt(deps, invocation.domain, handle.publicIp))) {
        const dnsRecord = `${invocation.domain} A ${handle.publicIp}`;
        result = {
          region: config.region,
          deployment: {
            status: "waiting-dns",
            address: handle.publicIp,
            dnsRecord,
          },
        };
      } else {
        const outcome = await runServer({
          command: "deploy",
          connect: () => handle.connect(),
          cwd: input.cwd,
          projectRoot: input.projectRoot,
          name: selector.name,
          environment: invocation.environment,
          envFile: invocation.envFile,
          ...(invocation.domain === undefined ? {} : { domain: invocation.domain }),
        });
        checks.push(...outcome.checks);
        warnings.push(...outcome.warnings);
        if (!outcome.ok || outcome.deployment === undefined) {
          const failure = outcome.error;
          throw new EveCliError({
            code: failure?.code ?? "EVE_SERVER_UPDATE_FAILED",
            message: failure?.message ?? "The server deploy did not complete.",
            remediation: failure?.remediation ?? "Rerun the same command; the server finishes any interrupted update from its own record.",
            source: failure?.source ?? "server",
          });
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
    } else if (invocation.command === "backup" || invocation.command === "restore") {
      const found = await findLightsailServer(lsInput, deps.lightsail ?? {});
      if (found.kind !== "found") {
        throw new EveCliError({
          code: "EVE_SERVER_NOT_DEPLOYED", source: "server",
          message: `This project has no AWS server for ${invocation.environment}-${invocation.name ?? ""}.`,
          remediation: "Run eden deploy --target aws first, or use eden destroy to remove a partially removed target.",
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
      for (const warning of destroyed.warnings) {
        warnings.push({ id: "EVE_LS_DESTROY_WARNING", message: warning });
      }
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
  if (price !== undefined) stdout(price.message);
  if (output.deployment?.status === "waiting-dns") {
    stdout(`eden deploy: the server is ready at ${output.deployment.address ?? ""}.`);
    stdout(`Add one DNS record, then run the same command again: ${output.deployment.dnsRecord ?? ""}`);
    return;
  }
  if (output.deployment !== undefined) {
    stdout(`eden deploy: AWS target ${output.name} ${output.deployment.status} — ${output.deployment.origin ?? ""}`);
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

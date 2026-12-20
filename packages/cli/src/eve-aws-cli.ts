import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { AwsNotSettled } from "./eve-aws-api.js";
import { prepareAwsRuntime, validateAwsRuntimeConfig, verifyAwsRuntime, type AwsPreparedRuntime } from "./eve-aws-build.js";
import { readAwsConfig, refuseAwsCredentialsInProject } from "./eve-aws-config.js";
import {
  AWS_CHECK, awsFailure, awsProjectId, awsWithCleanupFailure, validateAwsHarnessOptions, type AwsCandidateSummary, type AwsCommandResult,
  type AwsDeployment, type AwsHarnessOptions, type AwsRetainedItem,
} from "./eve-aws-contract.js";
import type { createAwsProvider } from "./eve-aws-provider.js";
import { requireAwsImageBudget } from "./eve-aws-registry.js";
import { awsLayout, verifyAwsLayout } from "./eve-aws-state.js";
import {
  buildEveCandidate, candidateMetadata, checkEveCandidateInputs, checkEveWorldPairing,
  DEFAULT_EVE_NODE_IMAGE, EveCompiledAgentError, readCompiledAgent, readInstalledManifest, untestedEveVersionWarning,
} from "./eve-candidate.js";
import { allChecksClear, check, safeText } from "./eve-checks.js";
import type { EvePreflightCheck, EvePreflightWarning } from "./eve-control-plane.js";
import { createDockerEveProjectBuilder, parseEveRelease } from "./eve-packaging.js";
import { EveRuntimeConfigError, readEveRuntimeConfig, type EveRuntimeConfig } from "./eve-runtime-config.js";
import { eveGenerationStateWriter, eveTargetStateWriter } from "./eve-target-state.js";
import { EVE_NAME_PATTERN, EveCliError, type EveCliCommand, type EveCliEnvironment, type EveCliExecutionRequest } from "./eve.js";

export interface AwsCliDependencies {
  provider?: typeof createAwsProvider;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

interface AwsSelectors {
  environment: EveCliEnvironment | null;
  name: string | null;
}

const REPEATED_OPTIONS: Readonly<Record<string, string>> = {
  "--target": "EVE_TARGET_REPEATED",
  "--project": "EVE_PROJECT_REPEATED",
  "--env": "EVE_ENV_REPEATED",
  "--name": "EVE_NAME_REPEATED",
  "--env-file": "EVE_ENV_FILE_REPEATED",
  "--aws-config": "EVE_AWS_CONFIG_INVALID",
};

const FAILURE_CHECK: Readonly<Record<string, string>> = {
  DEPLOY_INDETERMINATE: AWS_CHECK.ownership,
  EVE_AWS_ACCESS_FAILED: AWS_CHECK.access,
  EVE_AWS_CONFIG_INVALID: AWS_CHECK.access,
  EVE_AWS_SCOPE_MISMATCH: AWS_CHECK.access,
  EVE_AWS_SDK_MISSING: AWS_CHECK.access,
  EVE_AWS_WORLD_REQUIRED: AWS_CHECK.world,
  EVE_AWS_NETWORK_INVALID: AWS_CHECK.network,
  EVE_AWS_CERTIFICATE_UNSUPPORTED: AWS_CHECK.network,
  EVE_AWS_POSTGRES_UNAVAILABLE: AWS_CHECK.network,
  EVE_AWS_PUBLIC_ACCESS_BLOCKED: AWS_CHECK.network,
  EVE_AWS_IMAGE_TOO_LARGE: AWS_CHECK.image,
  EVE_AWS_OWNERSHIP_UNPROVEN: AWS_CHECK.ownership,
  EVE_AWS_RECEIPT_CORRUPT: AWS_CHECK.ownership,
  EVE_AWS_DRIFT: AWS_CHECK.ownership,
  EVE_AWS_CREATE_ROLLED_BACK: AWS_CHECK.ownership,
  EVE_AWS_UPDATE_ROLLED_BACK: AWS_CHECK.ownership,
  EVE_AWS_FENCE_FAILED: AWS_CHECK.fence,
  EVE_AWS_FENCE_LOST: AWS_CHECK.fence,
  EVE_AWS_FENCE_REFUSED: AWS_CHECK.fence,
  EVE_AWS_DATABASE_SHARED: AWS_CHECK.fence,
  EVE_HEALTH_FAILED: AWS_CHECK.serving,
  EVE_ENV_FILE_INVALID: "VAL-SEC-001",
  EVE_ENV_FILE_RACE: "VAL-SEC-001",
  EVE_ENV_RESERVED_VARIABLE: "VAL-SEC-002",
};

function inputFailure(code: string, message: string, remediation?: string): never {
  throw new EveCliError({ code, message, source: "cli", ...(remediation === undefined ? {} : { remediation }) });
}

function parseAwsArguments(args: readonly string[], command: EveCliCommand, selectors: AwsSelectors) {
  const values = new Map<string, string>();
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      if (json) inputFailure("EVE_OPTION_UNKNOWN", "Supply --json only once.");
      json = true;
      continue;
    }
    if (arg === undefined || !arg.startsWith("-")) {
      inputFailure("EVE_ARGUMENT_UNKNOWN", "The AWS command does not accept positional arguments.");
    }
    const equals = arg.indexOf("=");
    const option = equals < 0 ? arg : arg.slice(0, equals);
    const repeatedCode = Object.hasOwn(REPEATED_OPTIONS, option) ? REPEATED_OPTIONS[option] : undefined;
    if (repeatedCode === undefined) {
      inputFailure("EVE_OPTION_UNKNOWN", "The AWS command received an unsupported option.");
    }
    if (option === "--env-file" && command === "destroy") {
      inputFailure("EVE_ENV_FILE_UNSUPPORTED", "AWS destroy does not accept or read an env file.");
    }
    if (values.has(option)) {
      if (option === "--aws-config") throw awsFailure("EVE_AWS_CONFIG_INVALID", "Supply --aws-config only once.");
      inputFailure(repeatedCode, `Supply ${option} only once.`);
    }
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value.length === 0 || /[\r\n\0]/u.test(value) || (equals < 0 && value.startsWith("-"))) {
      if (option === "--aws-config") throw awsFailure("EVE_AWS_CONFIG_INVALID", "Supply a path with --aws-config.");
      inputFailure("EVE_OPTION_VALUE_MISSING", `Supply a value for ${option}.`);
    }
    if (option === "--target" && value !== "aws") {
      inputFailure("EVE_TARGET_INVALID", "This command requires --target aws.", "Retry with --target aws and the same explicit selectors.");
    }
    if (option === "--env") {
      if (value !== "preview" && value !== "production") {
        inputFailure("EVE_ENV_INVALID", "The --env option must be preview or production.");
      }
      selectors.environment = value;
    }
    if (option === "--name") {
      if (!EVE_NAME_PATTERN.test(value)) inputFailure("EVE_NAME_INVALID", "The --name option requires a lowercase alphanumeric name with optional dashes.");
      selectors.name = value;
    }
    values.set(option, value);
  }
  if (!values.has("--target")) {
    inputFailure("EVE_TARGET_INVALID", "AWS target selection must be explicit.", "Retry with --target aws and the same explicit selectors.");
  }
  const awsConfig = values.get("--aws-config");
  if (awsConfig === undefined) throw awsFailure("EVE_AWS_CONFIG_INVALID", "Supply a path with --aws-config.");
  const project = values.get("--project");
  if (project === undefined) inputFailure("EVE_PROJECT_INVALID", "AWS commands require an explicit --project.", "Retry with --project <dir>.");
  const { environment, name } = selectors;
  if (environment === null) inputFailure("EVE_ENV_INVALID", "AWS commands require an explicit --env.", "Retry with --env preview or --env production for the exact target.");
  if (name === null) inputFailure("EVE_NAME_REQUIRED", "AWS commands require an explicit --name.");
  const envFile = values.get("--env-file");
  if (command !== "destroy" && envFile === undefined) {
    inputFailure("EVE_ENV_FILE_INVALID", "AWS preflight and deploy require an explicit --env-file.", "Retry with --env-file <path> containing the protected runtime configuration.");
  }
  return { awsConfig, project, environment, name, envFile };
}

async function canonicalProjectRoot(cwd: string, project: string): Promise<string> {
  const lexical = resolve(cwd, project);
  const original = await lstat(lexical).catch(() => undefined);
  const projectRoot = await realpath(lexical).catch(() => undefined);
  const observed = projectRoot === undefined ? undefined : await lstat(projectRoot).catch(() => undefined);
  if (projectRoot === undefined || original?.isDirectory() !== true || observed?.isDirectory() !== true ||
      original.dev !== observed.dev || original.ino !== observed.ino) {
    throw new EveCliError({
      code: "EVE_PROJECT_ROOT_INVALID", source: "project", message: "The selected Eve project must be an existing, canonical directory.",
    });
  }
  return projectRoot;
}

async function readAwsEnvironmentFile(path: string, cwd: string): Promise<EveRuntimeConfig> {
  const selected = resolve(cwd, path);
  const original = await lstat(selected).catch((failure: NodeJS.ErrnoException) => {
    const missing = failure.code === "ENOENT" || failure.code === "ENOTDIR";
    throw new EveRuntimeConfigError({
      code: missing ? "EVE_ENV_FILE_NOT_FOUND" : "EVE_ENV_FILE_UNREADABLE", source: "--env-file",
      message: missing ? "The explicit AWS environment file does not exist." : "The explicit AWS environment file could not be inspected.",
      remediation: "Point --env-file to a readable regular file, then rerun the same command.",
    });
  });
  const canonical = await realpath(selected).catch(() => undefined);
  const observed = canonical === undefined ? undefined : await lstat(canonical).catch(() => undefined);
  if (canonical === undefined || !original.isFile() || original.nlink !== 1 || observed?.isFile() !== true || observed.nlink !== 1 ||
      original.dev !== observed.dev || original.ino !== observed.ino) {
    throw new EveRuntimeConfigError({
      code: "EVE_ENV_FILE_INVALID", source: "--env-file",
      message: "The explicit AWS environment must be a regular file with one path on disk.",
      remediation: "Supply an unchanged regular env file without hard links, then rerun the same command.",
    });
  }
  return readEveRuntimeConfig(canonical);
}

function awsRunFailure(error: unknown): EveCliError {
  if (error instanceof EveRuntimeConfigError) {
    return new EveCliError({ code: error.code, message: error.message, remediation: error.remediation, source: error.source ?? "aws" });
  }
  if (error instanceof EveCliError) {
    if (error.code !== "EVE_DOCKER_DAEMON_UNAVAILABLE" && error.code !== "EVE_DOCKER_ENGINE_MISMATCH") return error;
    return awsFailure("EVE_AWS_ACCESS_FAILED", "The selected local Docker engine could not be proved.", error.diagnostics);
  }
  // An inspection that found a committed resource no longer fully provisioned, outside a mutation that can wait.
  if (error instanceof AwsNotSettled) return awsFailure("EVE_AWS_DRIFT", error.message);
  return new EveCliError({
    code: "EVE_EXECUTION_FAILED", source: "aws", message: "The AWS command stopped without a verified outcome.",
    remediation: "Preserve the AWS generation receipts and inspect the failed checks before retrying the same selectors.",
  });
}

function requireClearChecks(checks: readonly EvePreflightCheck[]): void {
  if (allChecksClear(checks)) return;
  throw new EveCliError({
    code: "EVE_PREFLIGHT_FAILED", source: "aws", message: "The required AWS preflight checks did not pass.",
    remediation: "Resolve the failed checks, then rerun eden preflight --target aws with the same selectors.",
  });
}

function safeDeployment({ status, origin, dns, stackId, taskDefinitionArn, taskArn, imageDigest }: AwsDeployment): AwsDeployment {
  const { name, value } = dns.record;
  return { status, origin, dns: { status: dns.status, record: { name, type: "CNAME", value } }, stackId, taskDefinitionArn, taskArn, imageDigest };
}

type DeploySuccess = Extract<AwsCommandResult, { readonly command: "eden deploy"; readonly ok: true }>;
type DestroyOutcome = Extract<AwsCommandResult, { readonly command: "eden destroy" }>;

export async function runEveAwsCli(
  argv: readonly string[],
  options: AwsHarnessOptions = {},
  deps: AwsCliDependencies = {},
): Promise<number> {
  const json = argv.includes("--json");
  const selectedCommand = argv[0];
  const command = selectedCommand === "deploy" || selectedCommand === "destroy" ? selectedCommand : "preflight";
  const stdout = deps.stdout ?? ((chunk) => { process.stdout.write(chunk); });
  const stderr = deps.stderr ?? ((chunk) => { process.stderr.write(chunk); });
  const checks: EvePreflightCheck[] = [];
  const warnings: EvePreflightWarning[] = [];
  const selectors: AwsSelectors = { environment: null, name: null };
  const outcomes: { result?: AwsCommandResult; promotion?: DeploySuccess; destroy?: DestroyOutcome } = {};
  let candidate: AwsCandidateSummary | null = null;
  let runtimeConfig: EveRuntimeConfig | undefined;
  let prepared: AwsPreparedRuntime | undefined;
  let error: EveCliError | undefined;
  try {
    if (selectedCommand !== command) inputFailure("EVE_COMMAND_UNKNOWN", "Choose eden preflight, deploy, or destroy for AWS.");
    const args = parseAwsArguments(argv.slice(1), command, selectors);
    if (Object.keys(options).some((key) => key !== "harnessTags")) {
      throw awsFailure("EVE_AWS_CONFIG_INVALID", "The internal AWS harness options accept only harness tags.");
    }
    validateAwsHarnessOptions(options);
    const cwd = process.cwd();
    const config = await readAwsConfig(cwd, args.awsConfig);
    const request: EveCliExecutionRequest = {
      command, cwd, projectRoot: await canonicalProjectRoot(cwd, args.project), environment: args.environment, name: args.name,
      ...(args.envFile === undefined ? {} : { envFile: args.envFile }),
      ...(json ? { json: true } : {}),
    };
    const layout = awsLayout(request);
    await verifyAwsLayout(layout);
    const openProvider = async () => (deps.provider ?? (await import("./eve-aws-provider.js")).createAwsProvider)(config, options, {
      warn: (warning) => { warnings.push(warning); },
    });
    const checkSelectors = (result: AwsCommandResult) => {
      if (result.target !== "aws" || result.environment !== request.environment || result.name !== request.name) {
        throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The provider outcome did not match the selected AWS target.");
      }
    };
    if (command === "destroy") {
      const provider = await openProvider();
      const { projectRoot, environment, name } = request;
      await provider.destroy({ projectRoot, environment, name }, {}, checks, eveTargetStateWriter(layout), (result) => {
        checkSelectors(result);
        if (result.command !== "eden destroy") {
          throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The provider did not return an AWS destroy outcome.");
        }
        outcomes.destroy = result;
        outcomes.result = result;
      }, (code, message, remediation) => {
        throw new EveCliError({
          code, message, source: "aws",
          remediation: remediation ?? "Preserve the AWS receipts, then inspect the exact stack and native resources before retrying destroy.",
        });
      });
    } else {
      const credentialFiles = await refuseAwsCredentialsInProject(request.projectRoot, config.profile);
      let inputError: EveCliError | undefined;
      const inputs = await checkEveCandidateInputs(request, {
        async runtimeConfigLoader(path, invocationCwd) {
          try {
            return runtimeConfig = await readAwsEnvironmentFile(path, invocationCwd);
          } catch (failure: unknown) {
            inputError = awsRunFailure(failure);
            throw failure;
          }
        },
      });
      checks.push(...inputs.checks);
      warnings.push(...inputs.warnings);
      runtimeConfig = inputs.runtimeConfig;
      if (inputError !== undefined) throw inputError;
      requireClearChecks(checks);
      if (runtimeConfig === undefined) {
        inputFailure("EVE_ENV_FILE_INVALID", "The explicit AWS runtime environment could not be loaded.", "Correct --env-file and rerun preflight.");
      }
      await validateAwsRuntimeConfig(runtimeConfig);
      const provider = await openProvider();
      const access = await provider.checkAccess(request, {}, inputs);
      checks.push(...access.checks);
      warnings.push(...access.warnings);
      requireClearChecks(checks);
      const { engine } = access.scope;
      if (engine === undefined) throw awsFailure("EVE_AWS_ACCESS_FAILED", "The AWS candidate needs a pinned local Docker engine.");
      const generationId = `aws-${randomUUID()}`;
      const generationRoot = join(layout.generationsRoot, generationId);
      const state = eveGenerationStateWriter(layout, generationRoot);
      const packaged = await buildEveCandidate(request, {
        generationId,
        credentialFiles,
        builder: createDockerEveProjectBuilder({
          nodeImage: DEFAULT_EVE_NODE_IMAGE,
          scope: {
            socket: engine.socket, engineId: engine.id, assertPinned: () => engine.assertPinned(),
            writer: {
              async writeEvidence(file, data) {
                await verifyAwsLayout(layout);
                await state.writeEvidence(file, data);
              },
            },
          },
        }),
      }, layout.generationsRoot, runtimeConfig, checks);
      const { candidate: built, deployable, returnCode } = packaged.packaging;
      if (built !== null) candidate = candidateMetadata(built, undefined);
      const beforeDiscard = checks.length;
      await packaged.discardPackagingImage();
      if (returnCode === "CLEANUP_UNVERIFIED" || checks.length !== beforeDiscard) {
        throw new EveCliError({
          code: "CLEANUP_UNVERIFIED", source: "aws", message: "The intermediate local AWS packaging image could not be verified absent.",
          remediation: "Inspect only the recorded local image on the selected Docker engine before retrying.",
        });
      }
      if (built === null || !deployable) {
        const packagingCheck = packaged.packaging.checks.find((entry) => entry.id === returnCode);
        throw new EveCliError({
          code: returnCode === "EVE_PACKAGE_READY" ? "EVE_BUILD_FAILED" : returnCode, source: "aws",
          message: returnCode === "EVE_AWS_CREDENTIALS_IN_PROJECT" && packagingCheck !== undefined
            ? packagingCheck.reason
            : "The immutable AWS candidate could not be built.",
          remediation: packagingCheck?.remediation
            ?? "Resolve the local packaging checks, then rerun eden preflight --target aws with the same selectors.",
        });
      }
      requireClearChecks(checks);
      let compiled;
      try {
        compiled = await readCompiledAgent(built);
      } catch (error) {
        if (!(error instanceof EveCompiledAgentError)) throw error;
        throw new EveCliError({ code: error.code, source: "aws", message: error.message, remediation: error.remediation });
      }
      const workflowWorld = compiled.world;
      const untested = untestedEveVersionWarning(built.eveVersion);
      if (untested !== undefined) warnings.push(untested);
      const pairing = await checkEveWorldPairing(built, workflowWorld);
      if (pairing !== undefined) checks.push(pairing);
      if (workflowWorld !== "@workflow/world-postgres" || pairing?.status !== "passed" ||
          parseEveRelease((await readInstalledManifest(built.snapshotRoot, workflowWorld))?.version) === null) {
        throw awsFailure("EVE_AWS_WORLD_REQUIRED", "The compiled candidate did not prove an Eve-compatible Postgres World.");
      }
      checks.push(check(AWS_CHECK.world, "passed", "The compiled Postgres World pairs with the installed Eve build."));
      const projectId = awsProjectId(request.projectRoot);
      const inspection = await provider.inspectTarget(request, {}, { scope: access.scope, candidate: built, workflowWorld, compiled, projectId, runtimeConfig, warnings });
      checks.push(...inspection.checks);
      if (inspection.warnings !== warnings) warnings.push(...inspection.warnings);
      requireClearChecks(checks);
      const exact = await inspection.readExact();
      if (exact.target === undefined) {
        checks.push(...exact.failureChecks());
        throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The exact AWS target could not be proved.");
      }
      checks.push(...exact.checks);
      requireClearChecks(checks);
      const runtime = command === "deploy"
        ? (prepared = await prepareAwsRuntime(request, built, engine, runtimeConfig, generationId))
        : await verifyAwsRuntime(request, built, engine, runtimeConfig, generationId);
      if (prepared !== undefined) requireAwsImageBudget(prepared.archive);
      checks.push(...runtime.checks);
      candidate = candidateMetadata(built, runtime.imageDigest);
      requireClearChecks(checks);
      const result = {
        command: "eden preflight", target: "aws", environment: request.environment, name: request.name,
        ok: true, candidate, checks, warnings,
      } satisfies AwsCommandResult;
      if (command === "preflight") outcomes.result = result;
      else {
        const onPromotion = (outcome: AwsCommandResult) => {
          checkSelectors(outcome);
          if (outcome.command !== "eden deploy" || !outcome.ok || outcome.candidate.generationId !== generationId) {
            throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", "The promotion did not identify the verified AWS candidate.");
          }
          outcomes.promotion = outcome;
        };
        const applied = await provider.apply(request, {}, {
          verified: { candidate: built, projectId, runtimeEvidence: runtime, runtimeConfig, workflowWorld },
          target: exact.target, result, state, onPromotion,
        });
        checkSelectors(applied.result);
        if (applied.result.command === "eden deploy" && applied.result.ok) onPromotion(applied.result);
        outcomes.result = applied.result;
        error = applied.failure;
      }
    }
    if (outcomes.result?.ok === false) error ??= new EveCliError(outcomes.result.error);
    if (error === undefined && outcomes.result?.command !== `eden ${command}` && outcomes.promotion === undefined) {
      error = awsRunFailure(undefined);
    }
  } catch (failure: unknown) {
    error = awsRunFailure(failure);
  } finally {
    try {
      await prepared?.dispose();
    } catch (failure: unknown) {
      const cleanup = failure instanceof EveCliError && failure.code === "CLEANUP_UNVERIFIED" ? failure : new EveCliError({
        code: "CLEANUP_UNVERIFIED", source: "aws",
        message: "The disposable local AWS image or archive could not be verified removed.",
        remediation: "Inspect only the recorded local image and staging artifacts. Do not redeploy a promoted target to clean up local files.",
      });
      error = awsWithCleanupFailure(error, cleanup);
    }
  }

  try {
    const { result, promotion, destroy } = outcomes;
    const reportedChecks = [...(promotion?.checks ?? result?.checks ?? checks)];
    const failedCheck = error === undefined ? undefined : FAILURE_CHECK[error.code];
    if (error !== undefined && failedCheck !== undefined) {
      const failed = check(failedCheck, "failed", error.message, error.remediation);
      const index = reportedChecks.findIndex((value) => value.id === failedCheck);
      if (index < 0) reportedChecks.push(failed);
      else reportedChecks[index] = failed;
    }
    const retained = (items: readonly AwsRetainedItem[]) => items.map(({ id, reason, createdAt }) =>
      ({ id, reason: safeText(reason), ...(createdAt === undefined ? {} : { createdAt }) }));
    const destroyStatus = error === undefined || destroy?.status === "destroyed" || destroy?.status === "absent" ? destroy?.status :
      destroy?.status === "indeterminate" || error.code === "DEPLOY_INDETERMINATE" ||
      error.code === "EVE_DESTROY_INDETERMINATE" || error.code === "EVE_DESTROY_ABSENCE_UNPROVEN" ? "indeterminate" : "failed";
    const output = {
      command: `eden ${command}`, target: "aws", ok: error === undefined, ...selectors,
      checks: reportedChecks.map(({ id, status, message, remediation }) => check(id, status, message, remediation)),
      warnings: (promotion?.warnings ?? result?.warnings ?? warnings).map(({ id, message, remediation }) => ({
        id, message: safeText(message), ...(remediation === undefined ? {} : { remediation: safeText(remediation) }),
      })),
      ...(command === "destroy" ? { status: destroyStatus, retained: retained(destroy?.retained ?? []) } : { candidate: promotion?.candidate ?? candidate }),
      ...(promotion === undefined ? {} : { deployment: safeDeployment(promotion.deployment), retained: retained(promotion.retained) }),
      ...(error === undefined ? {} : { error: {
        code: error.code, message: safeText(error.message), remediation: safeText(error.remediation), source: safeText(error.source ?? "aws"),
        diagnostics: error.diagnostics.map(({ code, message, source }) => ({
          code, message: safeText(message), ...(source === undefined ? {} : { source: safeText(source) }),
        })),
      } }),
    };
    if (json) stdout(`${JSON.stringify(output)}\n`);
    else {
      const deployment = output.deployment;
      const detail = deployment === undefined ? destroyStatus ?? "ready" : deployment.origin;
      const notices = output.warnings.flatMap(({ id, message, remediation }) => [
        `! ${id} — ${message}`,
        ...(remediation === undefined ? [] : [`  → ${remediation}`]),
      ]).concat((output.retained ?? []).map(({ id, reason, createdAt }) =>
        `Retained ${id}${createdAt === undefined ? "" : ` (created ${createdAt})`}: ${reason}`));
      if (deployment?.dns.status === "pending") {
        notices.unshift(`Set the DNS-only CNAME ${deployment.dns.record.name} to ${deployment.dns.record.value}.`);
      }
      if (output.error === undefined) {
        stdout(`${[`${output.command}: AWS target ${output.environment}/${output.name} — ${detail}.`, ...notices].join("\n")}\n`);
      } else {
        const failedChecks = output.checks.filter(({ status }) => status === "failed" || status === "blocked")
          .map(({ id, message, remediation }) => `${id}: ${message}${remediation === undefined ? "" : `\n  ${remediation}`}`);
        if (deployment !== undefined) notices.unshift(`The proved AWS deployment is serving at ${deployment.origin}.`);
        if (command === "destroy" && (destroyStatus === "destroyed" || destroyStatus === "absent")) {
          notices.unshift(`The AWS target is proved ${destroyStatus}.`);
        }
        const diagnostics = output.error.diagnostics.map(({ code, message }) => `${code}: ${message}`);
        stderr(`${[...failedChecks, `${output.error.code}: ${output.error.message}\n  ${output.error.remediation}`, ...diagnostics, ...notices].join("\n")}\n`);
      }
    }
    return error === undefined ? 0 : 1;
  } finally {
    runtimeConfig?.dispose();
  }
}
